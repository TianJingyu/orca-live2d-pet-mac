import AppKit
import CoreGraphics
import Foundation
import WebKit

final class OverlayController: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKScriptMessageHandler {
    private let config: ShellConfig
    private let schemeHandler: AssetSchemeHandler
    private let menuActions = ContextMenuActions()

    private var ipc: IpcBridge?
    private var panel: FloatingPetPanel!
    private var webView: PetWebView!

    private var mode: OverlayMode
    private var zoom: Double
    private var isDragging = false
    private var isMenuOpen = false
    private var isVisible = true
    private var cursorWasInside = false
    private var lastMouseLoc: NSPoint = NSPoint(x: -99999, y: -99999)
    private var lastGazePushAt: TimeInterval = 0
    private var lastHitState = false
    private var interactiveBubbleRect: NSRect? = nil
    private var bubbleHovered = false

    private var pointerTimer: Timer?
    private var pageReady = false
    private var pendingStateJson: String? = nil

    private var currentModelId = "ds-h-v3"
    private var currentPersona = "healing"
    private var currentTargetMode = "workspace"
    private var currentPinnedBotName = ""
    private var currentBots: [MenuBotEntry] = []
    private var needsConfirmation = false
    private var currentConfirmKey = ""
    private var dismissedConfirmKey = ""
    private var needsYouCount = 0
    private var demoNeedsConfirmation = false

    private var confirmRequiresAttention: Bool {
        guard needsConfirmation else { return false }
        if currentConfirmKey.isEmpty {
            return dismissedConfirmKey.isEmpty
        }
        return currentConfirmKey != dismissedConfirmKey
    }
    private var currentCatalog: [MenuCatalogEntry] = []
    private var modelLoaded = false
    private var webglErrorCount = 0
    private var shuttingDown = false

    init(config: ShellConfig) {
        self.config = config
        self.mode = config.mode
        self.zoom = config.zoom
        self.schemeHandler = AssetSchemeHandler(
            webDir: config.webDir,
            modelsDir: config.modelsDir,
            customModelDir: config.customModelDir
        )
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupIpc()
        setupMenuCallbacks()
        setupWindowAndWebView()
        setupWorkspaceObservers()

        let shouldShow = computeDesiredVisibility()
        applyVisibility(shouldShow, force: true)
        loadOverlayPage()
        emitReady()

        if config.smokeTest {
            DispatchQueue.main.asyncAfter(deadline: .now() + 8.0) { [weak self] in
                self?.performShutdown("smoke-test-complete")
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        pointerTimer?.invalidate()
        pointerTimer = nil
    }

    private func setupIpc() {
        ipc = IpcBridge(
            parentPid: config.parentPid,
            onMessage: { [weak self] dict in
                self?.handleIpcMessage(dict)
            },
            onShutdown: { [weak self] reason in
                self?.performShutdown(reason)
            }
        )
    }

    private func setupMenuCallbacks() {
        menuActions.onSelectMode = { [weak self] nextMode in
            guard let self else { return }
            self.ipc?.send(["type": "switchMode", "mode": nextMode])
            if let m = OverlayMode(rawValue: nextMode) {
                self.mode = m
                self.applyVisibility(self.computeDesiredVisibility(), force: true)
            }
        }
        menuActions.onSelectTarget = { [weak self] targetMode, botName in
            guard let self else { return }
            self.currentTargetMode = targetMode
            self.currentPinnedBotName = (targetMode == "bot") ? botName : ""
            self.ipc?.send([
                "type": "selectTarget",
                "mode": targetMode,
                "botName": botName,
            ])
        }
        menuActions.onSelectModel = { [weak self] modelId in
            self?.ipc?.send(["type": "selectModel", "modelId": modelId])
        }
        menuActions.onSelectPersona = { [weak self] persona in
            self?.currentPersona = persona
            self?.ipc?.send(["type": "selectPersona", "persona": persona])
        }
        menuActions.onSelectZoom = { [weak self] zoomPct in
            self?.setZoomPct(zoomPct, notifyWorker: true)
        }
        menuActions.onResetPosition = { [weak self] in
            self?.resetPositionToBottomRight(notifyWorker: true)
        }
        menuActions.onTriggerDemo = { [weak self] state in
            self?.triggerDemoState(state)
        }
        menuActions.onQuitToSidebar = { [weak self] in
            self?.ipc?.send(["type": "switchMode", "mode": "sidebar"])
        }
    }

    private func setupWindowAndWebView() {
        let initialSize = currentPanelSize()
        let initialOrigin = computeInitialOrigin(size: initialSize)
        let frame = NSRect(origin: initialOrigin, size: initialSize)

        let panel = FloatingPetPanel(contentRect: frame)
        let contentView = NSView(frame: NSRect(origin: .zero, size: initialSize))
        contentView.wantsLayer = true
        contentView.layer?.isOpaque = false
        contentView.layer?.backgroundColor = NSColor.clear.cgColor
        contentView.autoresizingMask = [.width, .height]
        panel.contentView = contentView

        let wkConfig = WKWebViewConfiguration()
        wkConfig.setURLSchemeHandler(schemeHandler, forURLScheme: AssetSchemeHandler.scheme)
        wkConfig.userContentController.add(self, name: "orcaPet")
        wkConfig.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = PetWebView(frame: contentView.bounds, configuration: wkConfig)
        webView.autoresizingMask = [.width, .height]
        webView.navigationDelegate = self
        webView.applyTransparency()

        webView.onDragStateChanged = { [weak self] dragging in
            guard let self else { return }
            self.isDragging = dragging
            if dragging {
                self.panel.ignoresMouseEvents = false
            }
            if self.pageReady {
                self.webView.evaluateJavaScript(
                    "window.__setPetDragging && window.__setPetDragging(\(dragging ? "true" : "false"));",
                    completionHandler: nil
                )
            }
        }
        webView.onDragMove = { [weak self] desiredOrigin in
            self?.movePanelClamped(to: desiredOrigin)
        }
        webView.onDragEnd = { [weak self] in
            self?.emitPosition()
        }
        webView.onTap = { [weak self] x, y in
            let js = String(format: "window.__macTapAt && window.__macTapAt(%.2f, %.2f);", x, y)
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
        webView.onRightClick = { [weak self] event in
            self?.presentContextMenu(with: event)
        }
        webView.onZoomScroll = { [weak self] step in
            guard let self else { return }
            let nextPct = Int((self.zoom * 100.0).rounded()) + step * 10
            self.setZoomPct(nextPct, notifyWorker: true)
        }
        webView.onBubbleClick = { [weak self] x, y in
            let js = String(format: "window.__macBubbleClickAt && window.__macBubbleClickAt(%.2f, %.2f);", x, y)
            self?.webView.evaluateJavaScript(js, completionHandler: nil)
        }
        webView.isPointInInteractiveBubble = { [weak self] pt in
            guard let rect = self?.interactiveBubbleRect else { return false }
            return rect.contains(pt)
        }
        webView.onBubbleScroll = { [weak self] in
            guard let self, self.pageReady else { return }
            self.webView.evaluateJavaScript(
                "window.__onBubbleUserScroll && window.__onBubbleUserScroll();",
                completionHandler: nil
            )
        }

        contentView.addSubview(webView)
        self.panel = panel
        self.webView = webView
    }

    private func loadOverlayPage() {
        if let url = URL(string: "\(AssetSchemeHandler.scheme)://\(AssetSchemeHandler.host)/overlay-macos.html") {
            webView.load(URLRequest(url: url))
        }
    }

    private func setupWorkspaceObservers() {
        let nc = NSWorkspace.shared.notificationCenter
        nc.addObserver(
            self,
            selector: #selector(handleActiveAppChanged(_:)),
            name: NSWorkspace.didActivateApplicationNotification,
            object: nil
        )
        nc.addObserver(
            self,
            selector: #selector(handleActiveAppChanged(_:)),
            name: NSWorkspace.activeSpaceDidChangeNotification,
            object: nil
        )
    }

    @objc private func handleActiveAppChanged(_ notification: Notification) {
        if mode == .desktopOrca {
            applyVisibility(computeDesiredVisibility(), force: false)
        }
    }

    private func frontmostApp() -> NSRunningApplication? {
        NSWorkspace.shared.frontmostApplication
    }

    private func isOrcaFrontmost() -> Bool {
        guard let app = frontmostApp() else { return false }
        if config.orcaPid > 0 && app.processIdentifier == config.orcaPid {
            return true
        }
        if let bundle = app.bundleIdentifier?.lowercased() {
            if bundle == config.orcaBundleId.lowercased() || bundle.contains("stablyai.orca") {
                return true
            }
        }
        if let name = app.localizedName?.lowercased(), name == "orca" {
            return true
        }
        return false
    }

    private func computeDesiredVisibility() -> Bool {
        if isDragging || isMenuOpen || confirmRequiresAttention || demoNeedsConfirmation {
            return true
        }
        switch mode {
        case .desktopAll:
            return true
        case .desktopOrca:
            return isOrcaFrontmost()
        }
    }

    private func applyVisibility(_ visible: Bool, force: Bool) {
        if !force && visible == isVisible {
            return
        }
        isVisible = visible
        if visible {
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
            panel.orderFrontRegardless()
            webView.applyTransparency()
            if pageReady {
                webView.evaluateJavaScript("window.__setPetActive && window.__setPetActive(true);", completionHandler: nil)
            }
            startPointerTimer()
        } else {
            stopPointerTimer()
            panel.ignoresMouseEvents = true
            panel.orderOut(nil)
            if pageReady {
                webView.evaluateJavaScript("window.__setPetActive && window.__setPetActive(false);", completionHandler: nil)
            }
        }
        emitVisibility()
    }

    private func startPointerTimer() {
        stopPointerTimer()
        pointerTimer = Timer.scheduledTimer(withTimeInterval: 0.035, repeats: true) { [weak self] _ in
            self?.tickPointer()
        }
        if let timer = pointerTimer {
            RunLoop.main.add(timer, forMode: .common)
        }
    }

    private func isCursorInsideInteractiveBubble() -> Bool {
        guard let rect = interactiveBubbleRect, isVisible else { return false }
        let mouse = NSEvent.mouseLocation
        let frame = panel.frame
        guard frame.contains(mouse) else { return false }
        let cssPt = NSPoint(x: mouse.x - frame.minX, y: frame.maxY - mouse.y)
        return rect.contains(cssPt)
    }

    private func activateOrcaApp() {
        let orcaApp = NSRunningApplication.runningApplications(withBundleIdentifier: config.orcaBundleId).first
        orcaApp?.unhide()
        if let appURL = orcaApp?.bundleURL
            ?? NSWorkspace.shared.urlForApplication(withBundleIdentifier: config.orcaBundleId)
        {
            let openConfig = NSWorkspace.OpenConfiguration()
            openConfig.activates = true
            NSWorkspace.shared.openApplication(at: appURL, configuration: openConfig) { [weak self] app, error in
                if let error {
                    self?.ipc?.log("openApplication failed for Orca: \(error.localizedDescription)")
                }
                if app == nil || error != nil {
                    DispatchQueue.main.async {
                        orcaApp?.activate()
                    }
                }
            }
        } else {
            orcaApp?.activate()
        }
    }

    private func stopPointerTimer() {
        pointerTimer?.invalidate()
        pointerTimer = nil
    }

    private func tickPointer() {
        guard isVisible, pageReady else { return }

        if isDragging || isMenuOpen {
            if panel.ignoresMouseEvents {
                panel.ignoresMouseEvents = false
            }
            return
        }

        let mouse = NSEvent.mouseLocation
        let frame = panel.frame
        let inside = frame.contains(mouse)
        let cssPt = NSPoint(x: mouse.x - frame.minX, y: frame.maxY - mouse.y)
        let insideBubble = inside && (interactiveBubbleRect?.contains(cssPt) == true)
        if insideBubble != bubbleHovered {
            bubbleHovered = insideBubble
            webView.evaluateJavaScript(
                "window.__setBubbleHovered && window.__setBubbleHovered(\(insideBubble ? "true" : "false"));",
                completionHandler: nil
            )
        }
        if insideBubble {
            if panel.ignoresMouseEvents {
                panel.ignoresMouseEvents = false
            }
            lastHitState = true
        }

        let moved = abs(mouse.x - lastMouseLoc.x) > 0.5 || abs(mouse.y - lastMouseLoc.y) > 0.5
        let now = ProcessInfo.processInfo.systemUptime

        if !inside {
            if !panel.ignoresMouseEvents {
                panel.ignoresMouseEvents = true
            }
            if cursorWasInside {
                cursorWasInside = false
                lastHitState = false
                webView.evaluateJavaScript("window.__onCursorLeave && window.__onCursorLeave();", completionHandler: nil)
            }
            if !moved && now - lastGazePushAt < 0.14 {
                return
            }
        } else if !moved && cursorWasInside && now - lastGazePushAt < 0.12 {
            return
        }

        lastMouseLoc = mouse
        lastGazePushAt = now
        if inside {
            cursorWasInside = true
        }

        let sw = max(frame.width, 1)
        let sh = max(frame.height, 1)
        // Web coordinates have origin at top-left (y downward).
        let lx = (mouse.x - frame.minX) / sw
        let ly = (frame.maxY - mouse.y) / sh
        let gx = max(-1.0, min(1.0, (mouse.x - frame.midX) / max(sw * 1.15, 160.0)))
        let gy = max(-1.0, min(1.0, (mouse.y - frame.midY) / max(sh * 1.05, 160.0)))

        let js = String(
            format: "window.__macPointerTick && window.__macPointerTick(%.4f, %.4f, %.4f, %.4f, %@);",
            gx, gy, lx, ly, inside ? "true" : "false"
        )
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func currentPanelSize() -> NSSize {
        NSSize(
            width: round(config.width * zoom),
            height: round(config.height * zoom)
        )
    }

    private func computeInitialOrigin(size: NSSize) -> NSPoint {
        if let px = config.posX, let py = config.posY {
            let candidate = NSRect(origin: NSPoint(x: px, y: py), size: size)
            if NSScreen.screens.contains(where: { $0.visibleFrame.intersects(candidate) }) {
                return clampedOrigin(for: candidate.origin, size: size)
            }
        }
        return bottomRightOrigin(size: size)
    }

    private func bottomRightOrigin(size: NSSize) -> NSPoint {
        let screen = NSScreen.main ?? NSScreen.screens.first
        let vf = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        return NSPoint(
            x: round(vf.maxX - size.width - 24.0),
            y: round(vf.minY + 12.0)
        )
    }

    private func clampedOrigin(for origin: NSPoint, size: NSSize) -> NSPoint {
        let screens = NSScreen.screens
        guard !screens.isEmpty else { return origin }

        let center = NSPoint(x: origin.x + size.width * 0.5, y: origin.y + size.height * 0.5)
        let targetScreen = screens.first(where: { $0.visibleFrame.contains(center) })
            ?? screens.min(by: { a, b in
                let da = hypot(center.x - a.visibleFrame.midX, center.y - a.visibleFrame.midY)
                let db = hypot(center.x - b.visibleFrame.midX, center.y - b.visibleFrame.midY)
                return da < db
            })
            ?? screens[0]

        let vf = targetScreen.visibleFrame
        // Allow slight negative padding margin on edges so transparent canvas margins don't leave a gap.
        let marginX = min(size.width * 0.20, 80.0)
        let minX = vf.minX - marginX
        let maxX = vf.maxX - size.width + marginX
        let minY = vf.minY - 8.0
        let maxY = vf.maxY - size.height + 24.0

        let clampedX = min(max(origin.x, minX), max(minX, maxX))
        let clampedY = min(max(origin.y, minY), max(minY, maxY))
        return NSPoint(x: round(clampedX), y: round(clampedY))
    }

    private func movePanelClamped(to origin: NSPoint) {
        let size = panel.frame.size
        let clamped = clampedOrigin(for: origin, size: size)
        panel.setFrameOrigin(clamped)
    }

    private func setZoomPct(_ rawPct: Int, notifyWorker: Bool) {
        let clampedPct = max(60, min(160, rawPct))
        let nextZoom = Double(clampedPct) / 100.0
        if abs(nextZoom - zoom) < 0.001 {
            return
        }
        let oldFrame = panel.frame
        zoom = nextZoom
        let newSize = currentPanelSize()
        // Anchor around bottom-center so the character's feet stay grounded.
        let desiredOrigin = NSPoint(
            x: round(oldFrame.midX - newSize.width * 0.5),
            y: oldFrame.minY
        )
        let clamped = clampedOrigin(for: desiredOrigin, size: newSize)
        panel.setFrame(NSRect(origin: clamped, size: newSize), display: true)

        let js = String(format: "window.__onZoomChanged && window.__onZoomChanged(%.3f, %d);", zoom, clampedPct)
        webView.evaluateJavaScript(js, completionHandler: nil)

        if notifyWorker {
            ipc?.send(["type": "zoom", "zoomPct": clampedPct])
            emitPosition()
        }
    }

    private func resetPositionToBottomRight(notifyWorker: Bool) {
        let size = panel.frame.size
        let origin = bottomRightOrigin(size: size)
        panel.setFrameOrigin(origin)
        if notifyWorker {
            ipc?.send([
                "type": "resetPositionAck",
                "x": Int(round(origin.x)),
                "y": Int(round(origin.y)),
            ])
        }
        emitPosition()
    }

    private func triggerDemoState(_ state: String, text: String? = nil, botName: String? = nil) {
        demoNeedsConfirmation = (state == "confirm")
        applyVisibility(computeDesiredVisibility(), force: false)
        guard pageReady else { return }
        let payload: [Any] = [state, text ?? "", botName ?? ""]
        if let encoded = try? JSONSerialization.data(withJSONObject: payload),
           let json = String(data: encoded, encoding: .utf8)
        {
            webView.evaluateJavaScript(
                "window.__macTriggerDemo && window.__macTriggerDemo(...(\(json)));",
                completionHandler: nil
            )
        }
    }

    private func presentContextMenu(with event: NSEvent) {
        isMenuOpen = true
        panel.ignoresMouseEvents = false
        if pageReady {
            webView.evaluateJavaScript("window.__setPetMenuOpen && window.__setPetMenuOpen(true);", completionHandler: nil)
        }
        let menu = ContextMenuBuilder.buildMenu(
            currentMode: mode,
            currentTargetMode: currentTargetMode,
            currentPinnedBotName: currentPinnedBotName,
            bots: currentBots,
            currentModelId: currentModelId,
            currentPersona: currentPersona,
            currentZoomPct: Int(round(zoom * 100.0)),
            catalog: currentCatalog,
            target: menuActions
        )
        NSMenu.popUpContextMenu(menu, with: event, for: webView)
        isMenuOpen = false
        if pageReady {
            webView.evaluateJavaScript("window.__setPetMenuOpen && window.__setPetMenuOpen(false);", completionHandler: nil)
        }
        if mode == .desktopOrca {
            applyVisibility(computeDesiredVisibility(), force: false)
        }
    }

    private func frameDict() -> [String: Int] {
        let f = panel.frame
        return [
            "x": Int(round(f.origin.x)),
            "y": Int(round(f.origin.y)),
            "w": Int(round(f.size.width)),
            "h": Int(round(f.size.height)),
        ]
    }

    private func emitReady() {
        ipc?.send([
            "type": "ready",
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "windowId": panel.windowNumber,
            "mode": mode.rawValue,
            "visible": isVisible,
            "ignoresMouseEvents": panel.ignoresMouseEvents,
            "zoomPct": Int(round(zoom * 100.0)),
            "frame": frameDict(),
            "frontmostBundleId": frontmostApp()?.bundleIdentifier ?? "",
        ])
    }

    private func emitVisibility() {
        ipc?.send([
            "type": "visibility",
            "visible": isVisible,
            "webglActive": isVisible,
            "mode": mode.rawValue,
            "windowId": panel.windowNumber,
            "ignoresMouseEvents": panel.ignoresMouseEvents,
            "frontmostBundleId": frontmostApp()?.bundleIdentifier ?? "",
        ])
    }

    private func emitPosition() {
        let f = panel.frame
        ipc?.send([
            "type": "position",
            "x": Int(round(f.origin.x)),
            "y": Int(round(f.origin.y)),
            "frame": frameDict(),
        ])
    }

    private func pushStateToWeb(_ jsonString: String) {
        if !pageReady {
            pendingStateJson = jsonString
            return
        }
        if let literalData = try? JSONSerialization.data(withJSONObject: [jsonString]),
           let literal = String(data: literalData, encoding: .utf8)
        {
            webView.evaluateJavaScript(
                "window.__onOrcaState && window.__onOrcaState(JSON.parse((\(literal))[0]));",
                completionHandler: nil
            )
        }
    }

    private func handleIpcMessage(_ msg: [String: Any]) {
        guard let type = msg["type"] as? String else { return }

        switch type {
        case "state":
            if let customDir = msg["customModelDir"] as? String {
                schemeHandler.setCustomModelDir(customDir)
            }
            if let modelId = msg["modelId"] as? String, !modelId.isEmpty {
                currentModelId = modelId
            }
            if let settings = msg["settings"] as? [String: Any],
               let persona = settings["persona"] as? String, !persona.isEmpty
            {
                currentPersona = persona
            }
            if let tMode = msg["targetMode"] as? String {
                currentTargetMode = tMode
            }
            if let bName = msg["pinnedBotName"] as? String {
                currentPinnedBotName = bName
            }
            if let rawBots = msg["bots"] as? [[String: Any]] {
                currentBots = rawBots.compactMap { row in
                    guard let name = row["name"] as? String, !name.isEmpty else { return nil }
                    return MenuBotEntry(
                        name: name,
                        state: (row["state"] as? String) ?? "idle",
                        needsConfirmation: (row["needsConfirmation"] as? Bool) ?? false
                    )
                }
            }
            let prevAttention = confirmRequiresAttention
            if let nyc = msg["needsYouCount"] as? Int {
                needsYouCount = nyc
            } else if let nycD = msg["needsYouCount"] as? Double {
                needsYouCount = Int(round(nycD))
            }
            if let confirmFlag = (msg["needsConfirmation"] as? Bool) ?? (msg["needsConfirm"] as? Bool) {
                needsConfirmation = confirmFlag
            }
            if let ck = msg["confirmKey"] as? String {
                currentConfirmKey = ck
            } else if let bm = msg["botMessage"] as? [String: Any],
                      (bm["kind"] as? String) == "confirm",
                      let bmid = bm["id"] as? String
            {
                currentConfirmKey = bmid
            } else if !needsConfirmation {
                currentConfirmKey = ""
            }
            if !needsConfirmation {
                currentConfirmKey = ""
                dismissedConfirmKey = ""
                needsYouCount = 0
            }
            if confirmRequiresAttention != prevAttention {
                applyVisibility(computeDesiredVisibility(), force: false)
            }
            if let rawCatalog = msg["catalog"] as? [[String: Any]] {
                currentCatalog = rawCatalog.compactMap { row in
                    guard let id = row["id"] as? String,
                          let name = row["displayName"] as? String
                    else { return nil }
                    return MenuCatalogEntry(
                        id: id,
                        displayName: name,
                        downloaded: (row["downloaded"] as? Bool) ?? false,
                        sizeHint: (row["sizeHint"] as? String) ?? "",
                        category: (row["category"] as? String) ?? "community"
                    )
                }
            }
            if let data = try? JSONSerialization.data(withJSONObject: msg, options: []),
               let jsonString = String(data: data, encoding: .utf8)
            {
                pushStateToWeb(jsonString)
            }

        case "setMode":
            if let rawMode = msg["mode"] as? String, let next = OverlayMode(rawValue: rawMode) {
                mode = next
                applyVisibility(computeDesiredVisibility(), force: true)
            }

        case "setZoom":
            if let pct = msg["zoomPct"] as? Int {
                setZoomPct(pct, notifyWorker: false)
            } else if let pctD = msg["zoomPct"] as? Double {
                setZoomPct(Int(round(pctD)), notifyWorker: false)
            }

        case "resetPosition":
            resetPositionToBottomRight(notifyWorker: true)

        case "demo":
            let state = (msg["state"] as? String) ?? "clear"
            let text = msg["text"] as? String
            let botName = msg["botName"] as? String
            triggerDemoState(state, text: text, botName: botName)

        case "bubbleAction":
            guard pageReady else { break }
            if let clickDict = msg["clickAt"] as? [String: Any],
               let cx = (clickDict["x"] as? Double) ?? (clickDict["x"] as? Int).map(Double.init),
               let cy = (clickDict["y"] as? Double) ?? (clickDict["y"] as? Int).map(Double.init),
               cx.isFinite, cy.isFinite
            {
                let winPt = NSPoint(x: cx, y: panel.frame.height - cy)
                let nowTs = ProcessInfo.processInfo.systemUptime
                if let downEv = NSEvent.mouseEvent(
                    with: .leftMouseDown,
                    location: winPt,
                    modifierFlags: [],
                    timestamp: nowTs,
                    windowNumber: panel.windowNumber,
                    context: nil,
                    eventNumber: 1,
                    clickCount: 1,
                    pressure: 1.0
                ) {
                    webView.mouseDown(with: downEv)
                }
                if let upEv = NSEvent.mouseEvent(
                    with: .leftMouseUp,
                    location: winPt,
                    modifierFlags: [],
                    timestamp: nowTs + 0.015,
                    windowNumber: panel.windowNumber,
                    context: nil,
                    eventNumber: 1,
                    clickCount: 1,
                    pressure: 0.0
                ) {
                    webView.mouseUp(with: upEv)
                }
                break
            }
            var payload: [String: Any] = [:]
            if let dy = msg["deltaY"] as? Double { payload["deltaY"] = dy }
            else if let dyi = msg["deltaY"] as? Int { payload["deltaY"] = Double(dyi) }
            if let hv = msg["hover"] as? Bool { payload["hover"] = hv }
            if let cl = msg["close"] as? Bool { payload["close"] = cl }
            if let ex = msg["expand"] as? Bool { payload["expand"] = ex }
            if let data = try? JSONSerialization.data(withJSONObject: payload),
               let json = String(data: data, encoding: .utf8)
            {
                webView.evaluateJavaScript(
                    "window.__macBubbleAction && window.__macBubbleAction(\(json));",
                    completionHandler: nil
                )
            }

        case "probeHit":
            let reqId = (msg["requestId"] as? String) ?? ""
            let lx = (msg["lx"] as? Double) ?? 0.5
            let ly = (msg["ly"] as? Double) ?? 0.5
            let js = String(format: "window.__macProbePoint ? window.__macProbePoint(%.4f, %.4f) : null;", lx, ly)
            webView.evaluateJavaScript(js) { [weak self] result, error in
                guard let self else { return }
                let dict = result as? [String: Any]
                let hit = (dict?["hit"] as? Bool) ?? false
                let alpha = (dict?["alpha"] as? Int) ?? 0
                if !self.isDragging && !self.isMenuOpen {
                    self.panel.ignoresMouseEvents = !hit
                    self.lastHitState = hit
                }
                self.ipc?.send([
                    "type": "probeHitResult",
                    "requestId": reqId,
                    "ok": error == nil && dict != nil,
                    "hit": hit,
                    "alpha": alpha,
                    "ignoresMouseEvents": self.panel.ignoresMouseEvents,
                    "windowId": self.panel.windowNumber,
                    "error": error?.localizedDescription ?? "",
                ])
            }

        case "healthCheck":
            let reqId = (msg["requestId"] as? String) ?? ""
            let js = "window.__macGetHealth ? window.__macGetHealth() : null;"
            webView.evaluateJavaScript(js) { [weak self] result, _ in
                guard let self else { return }
                if let dict = result as? [String: Any] {
                    if let ml = dict["modelLoaded"] as? Bool { self.modelLoaded = ml }
                    if let mid = dict["modelId"] as? String, !mid.isEmpty { self.currentModelId = mid }
                    if let errs = dict["webglErrorCount"] as? Int { self.webglErrorCount = errs }
                }
                var payload: [String: Any] = [
                    "type": "health",
                    "requestId": reqId,
                    "running": true,
                    "pid": Int(ProcessInfo.processInfo.processIdentifier),
                    "windowId": self.panel.windowNumber,
                    "mode": self.mode.rawValue,
                    "visible": self.isVisible,
                    "ignoresMouseEvents": self.panel.ignoresMouseEvents,
                    "modelId": self.currentModelId,
                    "modelLoaded": self.modelLoaded,
                    "webglActive": self.isVisible,
                    "webglErrorCount": self.webglErrorCount,
                    "frontmostBundleId": self.frontmostApp()?.bundleIdentifier ?? "",
                    "zoomPct": Int(round(self.zoom * 100.0)),
                    "frame": self.frameDict(),
                ]
                if let dict = result as? [String: Any] {
                    if let eff = dict["effectiveState"] as? String { payload["effectiveState"] = eff }
                    if let tm = dict["targetMode"] as? String { payload["targetMode"] = tm }
                    if let bn = dict["pinnedBotName"] as? String { payload["pinnedBotName"] = bn }
                    if let bv = dict["bubbleVisible"] as? Bool { payload["bubbleVisible"] = bv }
                    if let bt = dict["bubbleText"] as? String { payload["bubbleText"] = bt }
                    if let bk = dict["bubbleKind"] as? String { payload["bubbleKind"] = bk }
                    if let sh = dict["bubbleScrollHeight"] as? Double { payload["bubbleScrollHeight"] = sh }
                    if let ch = dict["bubbleClientHeight"] as? Double { payload["bubbleClientHeight"] = ch }
                    if let st = dict["bubbleScrollTop"] as? Double { payload["bubbleScrollTop"] = st }
                    if let ho = dict["bubbleHasOverflow"] as? Bool { payload["bubbleHasOverflow"] = ho }
                    if let bp = dict["bubbleAutoHidePaused"] as? Bool { payload["bubbleAutoHidePaused"] = bp }
                    if let bh = dict["bubbleHovered"] as? Bool { payload["bubbleHovered"] = bh }
                    if let br = dict["bubbleRect"] { payload["bubbleRect"] = br }
                    if let obr = dict["bubbleOpenBtnRect"] { payload["bubbleOpenBtnRect"] = obr }
                    if let cbr = dict["bubbleCloseBtnRect"] { payload["bubbleCloseBtnRect"] = cbr }
                    if let ic = dict["idleCuteActive"] as? Bool { payload["idleCuteActive"] = ic }
                    if let ia = dict["idleCuteAct"] as? String { payload["idleCuteAct"] = ia }
                    if let icn = dict["idleCuteCount"] as? Int { payload["idleCuteCount"] = icn }
                    if let rot = dict["modelRotationDeg"] as? Double { payload["modelRotationDeg"] = rot }
                    if let wa = dict["workingAnimActive"] as? Bool { payload["workingAnimActive"] = wa }
                    if let wp = dict["workingPhase"] as? String { payload["workingPhase"] = wp }
                    if let wm = dict["workingPropsMounted"] as? Bool { payload["workingPropsMounted"] = wm }
                    if let aw = dict["activeWorkerCount"] as? Int { payload["activeWorkerCount"] = aw }
                    payload["needsConfirm"] = (dict["needsConfirm"] as? Bool) ?? self.needsConfirmation
                    payload["needsYouCount"] = (dict["needsYouCount"] as? Int) ?? self.needsYouCount
                    payload["confirmMinimized"] = (dict["confirmMinimized"] as? Bool) ?? false
                    payload["confirmKey"] = (dict["confirmKey"] as? String) ?? self.currentConfirmKey
                } else {
                    payload["needsConfirm"] = self.needsConfirmation
                    payload["needsYouCount"] = self.needsYouCount
                    payload["confirmMinimized"] = false
                    payload["confirmKey"] = self.currentConfirmKey
                }
                payload["confirmRequiresAttention"] = self.confirmRequiresAttention
                self.ipc?.send(payload)
            }

        case "quit":
            performShutdown("ipc-quit")

        default:
            break
        }
    }

    private func performShutdown(_ reason: String) {
        guard !shuttingDown else { return }
        shuttingDown = true
        ipc?.log("shutting down (\(reason))")
        stopPointerTimer()
        NSWorkspace.shared.notificationCenter.removeObserver(self)
        panel?.orderOut(nil)
        NSApplication.shared.terminate(nil)
        // Safety exit in case AppKit run loop stalls on teardown.
        DispatchQueue.global(qos: .userInteractive).asyncAfter(deadline: .now() + 0.15) {
            Foundation.exit(0)
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        // Strictly block all external network navigations inside the transparent overlay.
        if url.scheme?.lowercased() == AssetSchemeHandler.scheme && url.host?.lowercased() == AssetSchemeHandler.host {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        pageReady = true
        let pct = Int(round(zoom * 100.0))
        let activeLit = isVisible ? "true" : "false"
        webView.evaluateJavaScript(
            "window.__syncZoomPct && window.__syncZoomPct(\(pct));window.__setPetActive && window.__setPetActive(\(activeLit));",
            completionHandler: nil
        )
        if let pending = pendingStateJson {
            pendingStateJson = nil
            pushStateToWeb(pending)
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "orcaPet", let body = message.body as? [String: Any] else {
            return
        }
        guard let type = body["type"] as? String else { return }
        switch type {
        case "hit":
            let hit = (body["hit"] as? Bool) ?? false
            let keepInteractive = isDragging || isMenuOpen || bubbleHovered || isCursorInsideInteractiveBubble()
            lastHitState = hit || keepInteractive
            if !isDragging && !isMenuOpen {
                panel.ignoresMouseEvents = !(hit || keepInteractive)
            }

        case "modelLoaded":
            modelLoaded = (body["ok"] as? Bool) ?? false
            if let mid = body["modelId"] as? String, !mid.isEmpty {
                currentModelId = mid
            }
            if let errs = body["webglErrorCount"] as? Int {
                webglErrorCount = errs
            }
            ipc?.send([
                "type": "modelLoaded",
                "ok": modelLoaded,
                "modelId": currentModelId,
                "webglErrorCount": webglErrorCount,
                "error": (body["error"] as? String) ?? "",
                "windowId": panel.windowNumber,
            ])

        case "log":
            let level = (body["level"] as? String) ?? "info"
            let text = (body["message"] as? String) ?? ""
            if level == "error" && text.localizedCaseInsensitiveContains("webgl") {
                webglErrorCount += 1
            }
            ipc?.send(["type": "log", "level": level, "message": text])

        case "switchMode":
            if let next = body["mode"] as? String {
                ipc?.send(["type": "switchMode", "mode": next])
            }

        case "zoom":
            if let pct = body["zoomPct"] as? Int {
                setZoomPct(pct, notifyWorker: true)
            }

        case "openTarget":
            activateOrcaApp()
            ipc?.send([
                "type": "openTarget",
                "workspaceId": (body["workspaceId"] as? String) ?? "",
                "sessionId": (body["sessionId"] as? String) ?? "",
                "botName": (body["botName"] as? String) ?? "",
            ])

        case "replyDismissed":
            ipc?.send([
                "type": "replyDismissed",
                "id": (body["id"] as? String) ?? "",
                "botName": (body["botName"] as? String) ?? "",
            ])

        case "confirmDismissed":
            let dismissed = (body["dismissed"] as? Bool) ?? false
            let key = (body["key"] as? String) ?? ""
            let prevAttention = confirmRequiresAttention
            if dismissed {
                dismissedConfirmKey = key.isEmpty
                    ? (currentConfirmKey.isEmpty ? "__dismissed__" : currentConfirmKey)
                    : key
                demoNeedsConfirmation = false
            } else if key.isEmpty || key != dismissedConfirmKey {
                dismissedConfirmKey = ""
            }
            if confirmRequiresAttention != prevAttention {
                applyVisibility(computeDesiredVisibility(), force: false)
            }

        case "bubbleBounds":
            let visible = (body["visible"] as? Bool) ?? false
            if visible,
               let x = body["x"] as? Double,
               let y = body["y"] as? Double,
               let w = body["w"] as? Double,
               let h = body["h"] as? Double,
               w > 0, h > 0
            {
                let rect = NSRect(x: x, y: y, width: w, height: h)
                interactiveBubbleRect = rect
                let mouse = NSEvent.mouseLocation
                let frame = panel.frame
                let cssPt = NSPoint(x: mouse.x - frame.minX, y: frame.maxY - mouse.y)
                if frame.contains(mouse) && rect.contains(cssPt) {
                    let wasHovered = bubbleHovered
                    bubbleHovered = true
                    panel.ignoresMouseEvents = false
                    lastHitState = true
                    if !wasHovered && pageReady {
                        webView.evaluateJavaScript(
                            "window.__setBubbleHovered && window.__setBubbleHovered(true);",
                            completionHandler: nil
                        )
                    }
                }
            } else {
                interactiveBubbleRect = nil
                if bubbleHovered {
                    bubbleHovered = false
                    if pageReady {
                        webView.evaluateJavaScript(
                            "window.__setBubbleHovered && window.__setBubbleHovered(false);",
                            completionHandler: nil
                        )
                    }
                }
            }

        case "ready":
            emitReady()

        default:
            break
        }
    }
}
