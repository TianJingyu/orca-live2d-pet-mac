import AppKit
import Foundation

struct MenuCatalogEntry {
    let id: String
    let displayName: String
    let downloaded: Bool
    let sizeHint: String
    let category: String
}

struct MenuBotEntry {
    let name: String
    let state: String
    let needsConfirmation: Bool
}

final class ContextMenuActions: NSObject {
    var onSelectMode: ((String) -> Void)?
    var onSelectTarget: ((String, String) -> Void)?
    var onSelectModel: ((String) -> Void)?
    var onSelectPersona: ((String) -> Void)?
    var onSelectZoom: ((Int) -> Void)?
    var onResetPosition: (() -> Void)?
    var onTriggerDemo: ((String) -> Void)?
    var onQuitToSidebar: (() -> Void)?

    @objc func selectMode(_ sender: NSMenuItem) {
        if let val = sender.representedObject as? String {
            onSelectMode?(val)
        }
    }

    @objc func selectTarget(_ sender: NSMenuItem) {
        if let pair = sender.representedObject as? [String], pair.count == 2 {
            onSelectTarget?(pair[0], pair[1])
        }
    }

    @objc func selectModel(_ sender: NSMenuItem) {
        if let val = sender.representedObject as? String {
            onSelectModel?(val)
        }
    }

    @objc func selectPersona(_ sender: NSMenuItem) {
        if let val = sender.representedObject as? String {
            onSelectPersona?(val)
        }
    }

    @objc func selectZoom(_ sender: NSMenuItem) {
        if let val = sender.representedObject as? Int {
            onSelectZoom?(val)
        }
    }

    @objc func resetPosition(_ sender: NSMenuItem) {
        onResetPosition?()
    }

    @objc func triggerDemo(_ sender: NSMenuItem) {
        if let val = sender.representedObject as? String {
            onTriggerDemo?(val)
        }
    }

    @objc func quitToSidebar(_ sender: NSMenuItem) {
        onQuitToSidebar?()
    }
}

enum ContextMenuBuilder {
    static let personas: [(id: String, label: String)] = [
        ("healing", "温柔治愈 · Healing"),
        ("tsundere", "傲娇 · Tsundere"),
        ("genki", "元气 · Genki"),
        ("airhead", "天然呆 · Airhead"),
        ("kuudere", "三无 · Kuudere"),
        ("yandere", "病娇 · Yandere"),
    ]

    static let zoomPresets: [Int] = [75, 100, 125, 150]

    static let demoStates: [(id: String, label: String)] = [
        ("thinking", "思考中 (thinking)"),
        ("working", "工作（干饭敲电脑）(working)"),
        ("sing", "思考唱歌 (sing)"),
        ("waiting", "等待指示 (waiting)"),
        ("done", "任务完成 (done)"),
        ("confirm", "需要确认 + 气泡 (confirm)"),
        ("reply", "Bot 回复气泡 (reply)"),
        ("roll", "打滚撒娇 (roll)"),
        ("cute", "卖萌互动 (cute)"),
        ("clear", "恢复真实状态"),
    ]

    static func stateLabel(_ state: String, needsConfirmation: Bool) -> String {
        if needsConfirmation || state == "waiting" { return "⚠ 待确认" }
        switch state {
        case "thinking": return "思考中"
        case "working": return "工作中"
        case "done": return "已完成"
        case "error": return "出错"
        default: return "待机"
        }
    }

    static func buildMenu(
        currentMode: OverlayMode,
        currentTargetMode: String,
        currentPinnedBotName: String,
        bots: [MenuBotEntry],
        currentModelId: String,
        currentPersona: String,
        currentZoomPct: Int,
        catalog: [MenuCatalogEntry],
        target: ContextMenuActions
    ) -> NSMenu {
        let menu = NSMenu(title: "Live2D Pet")
        menu.autoenablesItems = false

        // Display mode options directly at top level for fast 1-click switching.
        let header = NSMenuItem(title: "显示模式", action: nil, keyEquivalent: "")
        header.isEnabled = false
        menu.addItem(header)

        let modeEntries: [(id: String, title: String)] = [
            ("desktop-all", "全桌面常驻"),
            ("desktop-orca", "仅跟随 Orca"),
            ("sidebar", "切回 Orca 侧栏"),
        ]
        for entry in modeEntries {
            let item = NSMenuItem(
                title: entry.title,
                action: #selector(ContextMenuActions.selectMode(_:)),
                keyEquivalent: ""
            )
            item.target = target
            item.representedObject = entry.id
            item.state = (entry.id == currentMode.rawValue) ? .on : .off
            menu.addItem(item)
        }

        menu.addItem(NSMenuItem.separator())

        // Follow target submenu (Workspace or specific Orca Bot)
        let targetSub = NSMenu(title: "跟随目标")
        targetSub.autoenablesItems = false
        let wsItem = NSMenuItem(
            title: "跟随当前工作区",
            action: #selector(ContextMenuActions.selectTarget(_:)),
            keyEquivalent: ""
        )
        wsItem.target = target
        wsItem.representedObject = ["workspace", ""]
        wsItem.state = (currentTargetMode != "bot") ? .on : .off
        targetSub.addItem(wsItem)

        if !bots.isEmpty {
            targetSub.addItem(NSMenuItem.separator())
            let botHeader = NSMenuItem(title: "指定跟随 Bot", action: nil, keyEquivalent: "")
            botHeader.isEnabled = false
            targetSub.addItem(botHeader)

            for bot in bots {
                let badge = stateLabel(bot.state, needsConfirmation: bot.needsConfirmation)
                let item = NSMenuItem(
                    title: "🤖 \(bot.name) · \(badge)",
                    action: #selector(ContextMenuActions.selectTarget(_:)),
                    keyEquivalent: ""
                )
                item.target = target
                item.representedObject = ["bot", bot.name]
                item.state = (currentTargetMode == "bot" && currentPinnedBotName == bot.name) ? .on : .off
                targetSub.addItem(item)
            }
        }
        let targetTitle = (currentTargetMode == "bot" && !currentPinnedBotName.isEmpty)
            ? "跟随: 🤖 \(currentPinnedBotName)"
            : "跟随目标"
        let targetRoot = NSMenuItem(title: targetTitle, action: nil, keyEquivalent: "")
        targetRoot.submenu = targetSub
        menu.addItem(targetRoot)

        menu.addItem(NSMenuItem.separator())

        // Models submenu
        let modelSub = NSMenu(title: "切换模型")
        modelSub.autoenablesItems = false
        let list = catalog.isEmpty ? [
            MenuCatalogEntry(id: "ds-h-v3", displayName: "大肥鱼 ds-h-v3", downloaded: true, sizeHint: "", category: "community"),
            MenuCatalogEntry(id: "gemini-little", displayName: "Gemini · 紫发猫耳与星星", downloaded: true, sizeHint: "", category: "community"),
            MenuCatalogEntry(id: "hiyori", displayName: "Hiyori · 官方示例", downloaded: true, sizeHint: "", category: "official"),
        ] : catalog
        for entry in list {
            let suffix: String
            if entry.category == "custom" {
                suffix = ""
            } else if entry.downloaded {
                suffix = " ✓"
            } else if !entry.sizeHint.isEmpty {
                suffix = " ↓ \(entry.sizeHint)"
            } else {
                suffix = " ↓"
            }
            let item = NSMenuItem(
                title: "\(entry.displayName)\(suffix)",
                action: #selector(ContextMenuActions.selectModel(_:)),
                keyEquivalent: ""
            )
            item.target = target
            item.representedObject = entry.id
            item.state = (entry.id == currentModelId) ? .on : .off
            modelSub.addItem(item)
        }
        let modelRoot = NSMenuItem(title: "切换模型", action: nil, keyEquivalent: "")
        modelRoot.submenu = modelSub
        menu.addItem(modelRoot)

        // Personas submenu
        let personaSub = NSMenu(title: "台词人设")
        personaSub.autoenablesItems = false
        for p in personas {
            let item = NSMenuItem(
                title: p.label,
                action: #selector(ContextMenuActions.selectPersona(_:)),
                keyEquivalent: ""
            )
            item.target = target
            item.representedObject = p.id
            item.state = (p.id == currentPersona) ? .on : .off
            personaSub.addItem(item)
        }
        let personaRoot = NSMenuItem(title: "台词人设", action: nil, keyEquivalent: "")
        personaRoot.submenu = personaSub
        menu.addItem(personaRoot)

        // Zoom submenu
        let zoomSub = NSMenu(title: "窗口缩放")
        zoomSub.autoenablesItems = false
        var matchedPreset = false
        for z in zoomPresets {
            let item = NSMenuItem(
                title: "\(z)%",
                action: #selector(ContextMenuActions.selectZoom(_:)),
                keyEquivalent: ""
            )
            item.target = target
            item.representedObject = z
            if z == currentZoomPct {
                item.state = .on
                matchedPreset = true
            }
            zoomSub.addItem(item)
        }
        if !matchedPreset {
            let customItem = NSMenuItem(title: "当前: \(currentZoomPct)%", action: nil, keyEquivalent: "")
            customItem.isEnabled = false
            customItem.state = .on
            zoomSub.addItem(NSMenuItem.separator())
            zoomSub.addItem(customItem)
        }
        let zoomRoot = NSMenuItem(title: "缩放 (\(currentZoomPct)%)", action: nil, keyEquivalent: "")
        zoomRoot.submenu = zoomSub
        menu.addItem(zoomRoot)

        // One-click playful cute/roll trigger
        let playfulItem = NSMenuItem(
            title: "✨ 卖萌 / 打滚",
            action: #selector(ContextMenuActions.triggerDemo(_:)),
            keyEquivalent: ""
        )
        playfulItem.target = target
        playfulItem.representedObject = "playful"
        menu.addItem(playfulItem)

        // Reset position
        let resetItem = NSMenuItem(
            title: "重置位置到右下角",
            action: #selector(ContextMenuActions.resetPosition(_:)),
            keyEquivalent: ""
        )
        resetItem.target = target
        menu.addItem(resetItem)

        // Demo state triggers
        let demoSub = NSMenu(title: "演示状态")
        demoSub.autoenablesItems = false
        for d in demoStates {
            let item = NSMenuItem(
                title: d.label,
                action: #selector(ContextMenuActions.triggerDemo(_:)),
                keyEquivalent: ""
            )
            item.target = target
            item.representedObject = d.id
            demoSub.addItem(item)
        }
        let demoRoot = NSMenuItem(title: "演示状态", action: nil, keyEquivalent: "")
        demoRoot.submenu = demoSub
        menu.addItem(demoRoot)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(
            title: "切回侧栏 / 退出悬浮",
            action: #selector(ContextMenuActions.quitToSidebar(_:)),
            keyEquivalent: ""
        )
        quitItem.target = target
        menu.addItem(quitItem)

        return menu
    }
}
