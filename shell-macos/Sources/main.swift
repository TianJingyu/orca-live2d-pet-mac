import AppKit
import Foundation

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

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let controller = OverlayController(config: config)
app.delegate = controller
app.run()
