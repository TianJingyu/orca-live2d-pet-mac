import AppKit
import Foundation
import WebKit

let config = ShellConfig.parse()

if let check = config.testPathSecurity {
    let resolved = PathSecurity.resolveContainedFile(
        rootDir: check.root,
        rawRelativePath: check.rel,
        allowedExtensions: PathSecurity.modelExtensions
    )
    if let url = resolved {
        print(url.path)
        Foundation.exit(0)
    } else {
        Foundation.exit(2)
    }
}

if config.testCssPoint {
    let testApp = NSApplication.shared
    testApp.setActivationPolicy(.accessory)
    let panelRect = NSRect(x: 0, y: 0, width: 525, height: 725)
    let testPanel = FloatingPetPanel(contentRect: panelRect)
    let testWebView = PetWebView(frame: panelRect, configuration: WKWebViewConfiguration())
    testPanel.contentView?.addSubview(testWebView)
    if let ev = NSEvent.mouseEvent(
        with: .leftMouseDown,
        location: NSPoint(x: 450, y: 697),
        modifierFlags: [],
        timestamp: 0,
        windowNumber: testPanel.windowNumber,
        context: nil,
        eventNumber: 0,
        clickCount: 1,
        pressure: 1
    ) {
        let pt = testWebView.cssPoint(from: ev)
        let ok = abs(pt.x - 450) < 0.5 && abs(pt.y - 28) < 0.5
        let json = String(
            format: "{\"isFlipped\":%@,\"x\":%.2f,\"y\":%.2f}",
            testWebView.isFlipped ? "true" : "false",
            pt.x,
            pt.y
        )
        print(json)
        Foundation.exit(ok ? 0 : 2)
    }
    Foundation.exit(2)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = OverlayController(config: config)
app.delegate = controller
app.run()
