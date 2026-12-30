import Foundation

enum OverlayMode: String {
    case desktopAll = "desktop-all"
    case desktopOrca = "desktop-orca"
}

struct ShellConfig {
    var webDir: String = ""
    var modelsDir: String = ""
    var customModelDir: String = ""
    var parentPid: pid_t = 0
    var orcaPid: pid_t = 0
    var orcaBundleId: String = "com.stablyai.orca"
    var mode: OverlayMode = .desktopAll
    var width: Double = 420.0
    var height: Double = 580.0
    var zoom: Double = 1.0
    var posX: Double? = nil
    var posY: Double? = nil
    var smokeTest: Bool = false
    var testCssPoint: Bool = false
    var testPathSecurity: (root: String, rel: String)? = nil

    static func parse(arguments: [String] = CommandLine.arguments) -> ShellConfig {
        var cfg = ShellConfig()
        var i = 1
        while i < arguments.count {
            let arg = arguments[i]
            func nextValue() -> String? {
                guard i + 1 < arguments.count else { return nil }
                i += 1
                return arguments[i]
            }

            switch arg {
            case "--web-dir":
                if let v = nextValue() { cfg.webDir = v }
            case "--models-dir":
                if let v = nextValue() { cfg.modelsDir = v }
            case "--custom-model-dir":
                if let v = nextValue() { cfg.customModelDir = v }
            case "--parent-pid":
                if let v = nextValue(), let p = Int32(v) { cfg.parentPid = p }
            case "--orca-pid":
                if let v = nextValue(), let p = Int32(v) { cfg.orcaPid = p }
            case "--orca-bundle-id":
                if let v = nextValue(), !v.isEmpty { cfg.orcaBundleId = v }
            case "--mode":
                if let v = nextValue(), let m = OverlayMode(rawValue: v) { cfg.mode = m }
            case "--width":
                if let v = nextValue(), let d = Double(v), d.isFinite {
                    cfg.width = max(240.0, min(900.0, d))
                }
            case "--height":
                if let v = nextValue(), let d = Double(v), d.isFinite {
                    cfg.height = max(300.0, min(1100.0, d))
                }
            case "--zoom":
                if let v = nextValue(), let d = Double(v), d.isFinite {
                    cfg.zoom = max(0.6, min(1.6, d))
                }
            case "--pos-x":
                if let v = nextValue(), let d = Double(v), d.isFinite {
                    cfg.posX = d
                }
            case "--pos-y":
                if let v = nextValue(), let d = Double(v), d.isFinite {
                    cfg.posY = d
                }
            case "--smoke-test":
                cfg.smokeTest = true
            case "--test-css-point":
                cfg.testCssPoint = true
            case "--test-path-security":
                if i + 2 < arguments.count {
                    cfg.testPathSecurity = (root: arguments[i + 1], rel: arguments[i + 2])
                    i += 2
                }
            default:
                break
            }
            i += 1
        }
        return cfg
    }
}
