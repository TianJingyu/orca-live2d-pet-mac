import Darwin
import Foundation

final class IpcBridge {
    private let writeQueue = DispatchQueue(label: "com.orca.live2d.ipc.write")
    private let readQueue = DispatchQueue(label: "com.orca.live2d.ipc.read")
    private let onMessage: ([String: Any]) -> Void
    private let onShutdown: (String) -> Void

    private var parentSource: DispatchSourceProcess?
    private var termSource: DispatchSourceSignal?
    private var intSource: DispatchSourceSignal?
    private var didRequestShutdown = false
    private let shutdownLock = NSLock()

    init(
        parentPid: pid_t,
        onMessage: @escaping ([String: Any]) -> Void,
        onShutdown: @escaping (String) -> Void
    ) {
        self.onMessage = onMessage
        self.onShutdown = onShutdown

        setupSignalHandlers()
        if parentPid > 1 {
            setupParentWatcher(parentPid: parentPid)
        }
        startStdinReader()
    }

    func send(_ payload: [String: Any]) {
        writeQueue.async {
            guard JSONSerialization.isValidJSONObject(payload),
                  var data = try? JSONSerialization.data(withJSONObject: payload, options: [])
            else {
                return
            }
            data.append(0x0A) // '\n'
            data.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress else { return }
                var written = 0
                let total = rawBuf.count
                while written < total {
                    let n = Darwin.write(STDOUT_FILENO, base.advanced(by: written), total - written)
                    if n <= 0 { break }
                    written += n
                }
            }
        }
    }

    func log(_ message: String) {
        let line = "[live2d-macos] \(message)\n"
        if let data = line.data(using: .utf8) {
            FileHandle.standardError.write(data)
        }
    }

    private func triggerShutdown(_ reason: String) {
        shutdownLock.lock()
        if didRequestShutdown {
            shutdownLock.unlock()
            return
        }
        didRequestShutdown = true
        shutdownLock.unlock()

        DispatchQueue.main.async { [onShutdown] in
            onShutdown(reason)
        }
    }

    private func setupSignalHandlers() {
        Darwin.signal(SIGTERM, SIG_IGN)
        Darwin.signal(SIGINT, SIG_IGN)

        let term = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        term.setEventHandler { [weak self] in
            self?.triggerShutdown("sigterm")
        }
        term.resume()
        self.termSource = term

        let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
        sigint.setEventHandler { [weak self] in
            self?.triggerShutdown("sigint")
        }
        sigint.resume()
        self.intSource = sigint
    }

    private func setupParentWatcher(parentPid: pid_t) {
        if Darwin.kill(parentPid, 0) != 0 && errno == ESRCH {
            triggerShutdown("parent-already-exited")
            return
        }

        let source = DispatchSource.makeProcessSource(
            identifier: parentPid,
            eventMask: .exit,
            queue: .main
        )
        source.setEventHandler { [weak self] in
            self?.triggerShutdown("parent-exit")
        }
        source.resume()
        self.parentSource = source
    }

    private func startStdinReader() {
        readQueue.async { [weak self] in
            var buffer = Data()
            var chunk = [UInt8](repeating: 0, count: 8192)
            while true {
                let n = Darwin.read(STDIN_FILENO, &chunk, chunk.count)
                if n > 0 {
                    buffer.append(contentsOf: chunk[0..<n])
                    while let newlineIndex = buffer.firstIndex(of: 0x0A) {
                        let lineData = buffer.subdata(in: buffer.startIndex..<newlineIndex)
                        buffer.removeSubrange(buffer.startIndex...newlineIndex)
                        self?.handleLineData(lineData)
                    }
                } else if n == 0 {
                    self?.triggerShutdown("stdin-eof")
                    return
                } else {
                    if errno == EINTR { continue }
                    self?.triggerShutdown("stdin-error")
                    return
                }
            }
        }
    }

    private func handleLineData(_ data: Data) {
        guard !data.isEmpty else { return }
        guard let obj = try? JSONSerialization.jsonObject(with: data, options: []),
              let dict = obj as? [String: Any]
        else {
            log("ignored malformed NDJSON line")
            return
        }
        DispatchQueue.main.async { [onMessage] in
            onMessage(dict)
        }
    }
}
