import AppKit
import Foundation
import WebKit

final class FloatingPetPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        level = .floating
        hidesOnDeactivate = false
        isMovable = false
        isMovableByWindowBackground = false
        isReleasedWhenClosed = false
        acceptsMouseMovedEvents = true
        ignoresMouseEvents = true
        sharingType = .readOnly
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
    }
}

final class PetWebView: WKWebView {
    var onDragStateChanged: ((Bool) -> Void)?
    var onDragMove: ((NSPoint) -> Void)?
    var onDragEnd: (() -> Void)?
    var onTap: ((CGFloat, CGFloat) -> Void)?
    var onRightClick: ((NSEvent) -> Void)?
    var onZoomScroll: ((Int) -> Void)?

    private var pointerDown = false
    private var isDragging = false
    private var dragStartMouse: NSPoint = .zero
    private var dragStartOrigin: NSPoint = .zero
    private var scrollAccum: CGFloat = 0

    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        true
    }

    override var isOpaque: Bool {
        false
    }

    func applyTransparency() {
        setValue(false, forKey: "drawsBackground")
        if #available(macOS 12.0, *) {
            underPageBackgroundColor = .clear
        }
        wantsLayer = true
        layer?.isOpaque = false
        layer?.backgroundColor = NSColor.clear.cgColor
    }

    override func mouseDown(with event: NSEvent) {
        pointerDown = true
        isDragging = false
        dragStartMouse = NSEvent.mouseLocation
        dragStartOrigin = window?.frame.origin ?? .zero
        onDragStateChanged?(false)
    }

    override func mouseDragged(with event: NSEvent) {
        guard pointerDown else { return }
        let current = NSEvent.mouseLocation
        let dx = current.x - dragStartMouse.x
        let dy = current.y - dragStartMouse.y
        if !isDragging && hypot(dx, dy) > 5.0 {
            isDragging = true
            onDragStateChanged?(true)
        }
        if isDragging {
            onDragMove?(NSPoint(x: dragStartOrigin.x + dx, y: dragStartOrigin.y + dy))
        }
    }

    override func mouseUp(with event: NSEvent) {
        guard pointerDown else { return }
        let wasDragging = isDragging
        pointerDown = false
        isDragging = false
        onDragStateChanged?(false)

        if wasDragging {
            onDragEnd?()
            return
        }

        let local = convert(event.locationInWindow, from: nil)
        let cssX = local.x
        let cssY = bounds.height - local.y
        onTap?(cssX, cssY)
    }

    override func rightMouseDown(with event: NSEvent) {
        pointerDown = false
        if isDragging {
            isDragging = false
            onDragStateChanged?(false)
            onDragEnd?()
        }
        onRightClick?(event)
    }

    override func scrollWheel(with event: NSEvent) {
        let mods = event.modifierFlags
        if mods.contains(.command) || mods.contains(.control) {
            scrollAccum += event.scrollingDeltaY
            let threshold: CGFloat = event.hasPreciseScrollingDeltas ? 12.0 : 0.1
            if abs(scrollAccum) >= threshold {
                let step = scrollAccum > 0 ? 1 : -1
                scrollAccum = 0
                onZoomScroll?(step)
            }
            return
        }
        super.scrollWheel(with: event)
    }
}
