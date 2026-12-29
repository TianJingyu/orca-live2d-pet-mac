import Foundation
import WebKit

enum PathSecurity {
    static let webExtensions: Set<String> = [
        "html", "js", "css", "json", "png", "jpg", "jpeg", "webp", "svg", "woff2",
    ]
    static let modelExtensions: Set<String> = [
        "json", "moc3", "moc", "mtn", "png", "jpg", "jpeg", "webp", "wav", "mp3", "ogg",
    ]

    static func mimeType(forExtension ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js": return "application/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json; charset=utf-8"
        case "mtn": return "text/plain; charset=utf-8"
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "svg": return "image/svg+xml"
        case "woff2": return "font/woff2"
        case "wav": return "audio/wav"
        case "mp3": return "audio/mpeg"
        case "ogg": return "audio/ogg"
        case "moc3", "moc": return "application/octet-stream"
        default: return "application/octet-stream"
        }
    }

    static func resolveContainedFile(
        rootDir: String,
        rawRelativePath: String,
        allowedExtensions: Set<String>
    ) -> URL? {
        guard !rootDir.isEmpty, !rawRelativePath.isEmpty, rawRelativePath.utf8.count <= 1024 else {
            return nil
        }

        // Reject raw traversal, null bytes, backslashes, Windows colons, query/hash markers.
        if rawRelativePath.contains("\0")
            || rawRelativePath.contains("\\")
            || rawRelativePath.contains(":")
            || rawRelativePath.contains("?")
            || rawRelativePath.contains("#")
            || rawRelativePath.hasPrefix("/")
        {
            return nil
        }

        guard let decoded = rawRelativePath.removingPercentEncoding else {
            return nil
        }
        if decoded.contains("\0")
            || decoded.contains("\\")
            || decoded.contains(":")
            || decoded.contains("?")
            || decoded.contains("#")
            || decoded.hasPrefix("/")
        {
            return nil
        }

        // Also defend against double-encoded traversal segments.
        if let doubleDecoded = decoded.removingPercentEncoding, doubleDecoded != decoded {
            if doubleDecoded.contains("..") || doubleDecoded.contains("\0") || doubleDecoded.hasPrefix("/") {
                return nil
            }
        }

        let rawParts = decoded.split(separator: "/", omittingEmptySubsequences: false)
        var segments: [String] = []
        for part in rawParts {
            let s = String(part)
            if s.isEmpty || s == "." { continue }
            if s == ".." { return nil }
            segments.append(s)
        }
        guard !segments.isEmpty else { return nil }

        let fileManager = FileManager.default
        var isRootDir: ObjCBool = false
        guard fileManager.fileExists(atPath: rootDir, isDirectory: &isRootDir), isRootDir.boolValue else {
            return nil
        }

        let canonicalRoot = URL(fileURLWithPath: rootDir)
            .resolvingSymlinksInPath()
            .standardizedFileURL
        let rootPrefix = canonicalRoot.path.hasSuffix("/") ? canonicalRoot.path : canonicalRoot.path + "/"

        var cursor = canonicalRoot
        for seg in segments {
            cursor = cursor.appendingPathComponent(seg)
            guard let attrs = try? fileManager.attributesOfItem(atPath: cursor.path) else {
                return nil
            }
            if let fileType = attrs[.type] as? FileAttributeType, fileType == .typeSymbolicLink {
                return nil
            }
        }

        let canonicalFile = cursor.resolvingSymlinksInPath().standardizedFileURL
        guard canonicalFile.path.hasPrefix(rootPrefix) else {
            return nil
        }
        guard let finalAttrs = try? fileManager.attributesOfItem(atPath: canonicalFile.path),
              let finalType = finalAttrs[.type] as? FileAttributeType,
              finalType == .typeRegular
        else {
            return nil
        }

        let ext = canonicalFile.pathExtension.lowercased()
        guard allowedExtensions.contains(ext) else {
            return nil
        }
        return canonicalFile
    }
}

final class AssetSchemeHandler: NSObject, WKURLSchemeHandler {
    static let scheme = "orca-pet"
    static let host = "local"

    private let webDir: String
    private let modelsDir: String
    private var customModelDir: String
    private let lock = NSLock()
    private var stoppedTasks = Set<ObjectIdentifier>()

    init(webDir: String, modelsDir: String, customModelDir: String) {
        self.webDir = webDir
        self.modelsDir = modelsDir
        self.customModelDir = customModelDir
        super.init()
    }

    func setCustomModelDir(_ dir: String) {
        lock.lock()
        self.customModelDir = dir
        lock.unlock()
    }

    private func getCustomModelDir() -> String {
        lock.lock()
        defer { lock.unlock() }
        return customModelDir
    }

    private func markStopped(_ task: WKURLSchemeTask) {
        lock.lock()
        stoppedTasks.insert(ObjectIdentifier(task))
        lock.unlock()
    }

    private func consumeIfActive(_ task: WKURLSchemeTask) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return !stoppedTasks.contains(ObjectIdentifier(task))
    }

    private func clearTask(_ task: WKURLSchemeTask) {
        lock.lock()
        stoppedTasks.remove(ObjectIdentifier(task))
        lock.unlock()
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url else {
            respondError(urlSchemeTask, url: URL(string: "orca-pet://local/")!, statusCode: 400, body: "Bad Request")
            return
        }

        guard url.scheme?.lowercased() == Self.scheme, url.host?.lowercased() == Self.host else {
            respondError(urlSchemeTask, url: url, statusCode: 403, body: "Forbidden host")
            return
        }

        // Preserve percent-encoded path segments for strict validation inside PathSecurity.
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let rawPath = comps?.percentEncodedPath ?? url.path
        if rawPath.isEmpty || rawPath == "/" {
            serve(urlSchemeTask, url: url, root: webDir, rel: "overlay-macos.html", allowlist: PathSecurity.webExtensions)
            return
        }

        let trimmed = rawPath.hasPrefix("/") ? String(rawPath.dropFirst()) : rawPath
        if trimmed.hasPrefix("models/") {
            let rel = String(trimmed.dropFirst("models/".count))
            serve(urlSchemeTask, url: url, root: modelsDir, rel: rel, allowlist: PathSecurity.modelExtensions)
        } else if trimmed.hasPrefix("custom-model/") {
            let rel = String(trimmed.dropFirst("custom-model/".count))
            serve(urlSchemeTask, url: url, root: getCustomModelDir(), rel: rel, allowlist: PathSecurity.modelExtensions)
        } else {
            serve(urlSchemeTask, url: url, root: webDir, rel: trimmed, allowlist: PathSecurity.webExtensions)
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        markStopped(urlSchemeTask)
    }

    private func serve(
        _ task: WKURLSchemeTask,
        url: URL,
        root: String,
        rel: String,
        allowlist: Set<String>
    ) {
        guard let fileURL = PathSecurity.resolveContainedFile(
            rootDir: root,
            rawRelativePath: rel,
            allowedExtensions: allowlist
        ) else {
            respondError(task, url: url, statusCode: 403, body: "Forbidden or not found")
            return
        }

        guard let data = try? Data(contentsOf: fileURL) else {
            respondError(task, url: url, statusCode: 404, body: "Not found")
            return
        }

        guard consumeIfActive(task) else {
            clearTask(task)
            return
        }

        let mime = PathSecurity.mimeType(forExtension: fileURL.pathExtension)
        let headers: [String: String] = [
            "Content-Type": mime,
            "Content-Length": String(data.count),
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
        ]
        guard let response = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        ) else {
            clearTask(task)
            return
        }

        task.didReceive(response)
        if consumeIfActive(task) {
            task.didReceive(data)
        }
        if consumeIfActive(task) {
            task.didFinish()
        }
        clearTask(task)
    }

    private func respondError(_ task: WKURLSchemeTask, url: URL, statusCode: Int, body: String) {
        guard consumeIfActive(task) else {
            clearTask(task)
            return
        }
        let data = Data(body.utf8)
        let headers: [String: String] = [
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": String(data.count),
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
        ]
        if let response = HTTPURLResponse(
            url: url,
            statusCode: statusCode,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        ) {
            task.didReceive(response)
            if consumeIfActive(task) {
                task.didReceive(data)
            }
            if consumeIfActive(task) {
                task.didFinish()
            }
        }
        clearTask(task)
    }
}
