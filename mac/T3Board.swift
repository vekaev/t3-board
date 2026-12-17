// T3 Board as a Mac app: one window with the board's page in WebKit, and the board server kept running
// while the app is open. No browser and no pairing code: the app lets itself in with the board's key file.
//
// - A board already answering on 127.0.0.1:3774 (the login item from `bin/t3-board install`) is used as it is.
//   When the login item is loaded but not answering yet (right after a restart, when the app can open first),
//   the app waits for it instead of taking its port. Otherwise the app starts its own copy of the server
//   (Contents/Resources/board) with the Mac's Node, and stops it when the app quits.
// - Links that leave the board open in the default browser; t3code:// links go to T3 Code.
// - The header of the page moves the window, as a title bar does.
// - T3 Board → Board Address… shows the board of another Mac instead (its https Tailscale address). Then the app
//   starts no server and uses no key file: the board's own locked page pairs it once with a code, and the cookie
//   stays in the app's WebKit store.
// Built by mac/build.sh with swiftc; no Xcode project.

import AppKit
import CryptoKit
import WebKit

// The same settings as the server reads (PORT is T3_BOARD_APP_PORT here, so a Dock launch never picks up a
// stray PORT); normally none is set. Checks use them to run the app on a test board.
let env = ProcessInfo.processInfo.environment
let port = Int(env["T3_BOARD_APP_PORT"] ?? "") ?? 3774
let base = URL(string: "http://127.0.0.1:\(port)/")!
let boardHome = URL(fileURLWithPath: env["T3_BOARD_HOME"] ?? "\(NSHomeDirectory())/.t3-board")
// For checks, so a test copy runs beside the owner's app (same bundle id) without touching its settings or data:
// its own settings suite, its own WebKit store, and a log file that takes the links instead of the browser (and
// lets a test script log, take snapshots next to it, and quit the app).
let defaults = env["T3_BOARD_APP_DEFAULTS"].flatMap { UserDefaults(suiteName: $0) } ?? .standard
let testLog = env["T3_BOARD_APP_TEST_LOG"]

// ---------- the board's address ----------

/// Where the board is: this Mac, or another Mac's https address kept as its origin ("https://name.ts.net/").
enum BoardAddress {
    struct Refused: Error, CustomStringConvertible { let description: String }
    static let key = "boardAddress"

    /// The origin of a typed address, or nil for this Mac. Another Mac only by https. An address on this Mac
    /// (127.0.0.1, localhost, ::1, 127.1 and the like) is This Mac on the app's own port, and refused on any other
    /// port: this Mac's key cookie is set for 127.0.0.1 and cookies ignore ports, so another port in the app's web view
    /// would be sent the key. Only `allowLocalhost` (T3_BOARD_APP_ADDRESS, for checks) may name localhost on another
    /// port, a different cookie host. A path, query or login in what was typed is dropped or refused: the board lives at "/".
    static func parse(_ typed: String, allowLocalhost: Bool = false) throws -> URL? {
        var text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { throw Refused(description: "Type the other Mac's address, e.g. https://other-mac.your-tailnet.ts.net") }
        if !text.contains("://") { text = "https://" + text }
        guard let parts = URLComponents(string: text), let scheme = parts.scheme?.lowercased(),
              let host = parts.host?.lowercased(), !host.isEmpty else { throw Refused(description: "That is not a web address.") }
        guard parts.user == nil, parts.password == nil else { throw Refused(description: "The address must not carry a login.") }
        guard scheme == "https" || scheme == "http" else { throw Refused(description: "Only https:// addresses.") }
        if isThisMac(host) {
            if parts.port == port { return nil } // this Mac's own board
            let named = host.trimmingCharacters(in: CharacterSet(charactersIn: "."))
            guard allowLocalhost && named == "localhost" else {
                throw Refused(description: "That address is on this Mac. For this Mac's board press Use This Mac; for another Mac type its https Tailscale address.")
            }
        } else if scheme != "https" {
            throw Refused(description: "Only https:// addresses for another Mac.")
        }
        var origin = URLComponents()
        origin.scheme = scheme
        origin.host = host
        origin.port = parts.port
        origin.path = "/"
        guard let url = origin.url else { throw Refused(description: "That is not a web address.") }
        return url
    }

    /// A host that is this Mac: localhost (and *.localhost), 0.0.0.0, 127.x in any spelling WebKit accepts
    /// (127.1, 2130706433, 0x7f000001), ::1 and ::ffff:127.x.
    static func isThisMac(_ host: String) -> Bool {
        var name = host.lowercased()
        if name.hasPrefix("[") && name.hasSuffix("]") { name = String(name.dropFirst().dropLast()) }
        while name.hasSuffix(".") { name.removeLast() }
        if name == "localhost" || name.hasSuffix(".localhost") { return true }
        var v4 = in_addr()
        if inet_aton(name, &v4) != 0 {
            let first = UInt32(bigEndian: v4.s_addr) >> 24
            return first == 127 || first == 0
        }
        var v6 = in6_addr()
        if inet_pton(AF_INET6, name, &v6) == 1 {
            let b = withUnsafeBytes(of: &v6) { Array($0) }
            if b.allSatisfy({ $0 == 0 }) || (b[0..<15].allSatisfy { $0 == 0 } && b[15] == 1) { return true }
            if b[0..<10].allSatisfy({ $0 == 0 }) && b[10] == 0xff && b[11] == 0xff { return b[12] == 127 || b[12] == 0 }
        }
        return false
    }

    /// The address at launch: T3_BOARD_APP_ADDRESS for checks ("" or "this-mac" is this Mac), else the saved one.
    static func saved() -> URL? {
        if let text = env["T3_BOARD_APP_ADDRESS"] {
            if text.isEmpty || text == "this-mac" { return nil }
            return (try? parse(text, allowLocalhost: true)) ?? nil
        }
        return (try? parse(defaults.string(forKey: key) ?? "")) ?? nil
    }

    /// "name.ts.net", or "127.0.0.1:3991" when the address names a port.
    static func label(_ url: URL) -> String { (url.host ?? url.absoluteString) + (url.port.map { ":\($0)" } ?? "") }

    static func effectivePort(_ url: URL) -> Int { url.port ?? (url.scheme?.lowercased() == "https" ? 443 : 80) }

    /// Same scheme, host and port: the page may go there inside the app.
    static func sameOrigin(_ url: URL, _ origin: URL) -> Bool {
        url.scheme?.lowercased() == origin.scheme && url.host?.lowercased() == origin.host && effectivePort(url) == effectivePort(origin)
    }
}

/// The HTTP status a GET of `url` gets within `timeout` seconds, or nil when nothing answers.
func httpStatus(of url: URL, timeout: Double) -> Int? {
    var request = URLRequest(url: url)
    request.timeoutInterval = timeout
    let done = DispatchSemaphore(value: 0)
    var status: Int?
    URLSession.shared.dataTask(with: request) { _, response, _ in
        status = (response as? HTTPURLResponse)?.statusCode
        done.signal()
    }.resume()
    _ = done.wait(timeout: .now() + timeout + 1)
    return status
}

// ---------- the server ----------

final class Server {
    private(set) var process: Process?

    /// True when something answers on the board's address within a second.
    func answers() -> Bool {
        var request = URLRequest(url: base)
        request.timeoutInterval = 1
        let done = DispatchSemaphore(value: 0)
        var ok = false
        URLSession.shared.dataTask(with: request) { _, response, _ in
            ok = (response as? HTTPURLResponse) != nil
            done.signal()
        }.resume()
        _ = done.wait(timeout: .now() + 1.5)
        return ok
    }

    /// Node 24 or newer: the usual places first, then whatever the login shell finds (nvm, volta, asdf…).
    func findNode() -> (path: String?, problem: String?) {
        var candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "\(NSHomeDirectory())/.volta/bin/node"]
        if let shell = run("/bin/zsh", ["-lc", "command -v node"]) { candidates.append(shell) }
        var tooOld: String?
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            guard let version = run(path, ["-p", "process.versions.node"]),
                  let major = Int(version.split(separator: ".").first ?? "") else { continue }
            if major >= 24 { return (path, nil) }
            tooOld = "Node \(version) at \(path) is too old"
        }
        return (nil, tooOld ?? "Node was not found")
    }

    /// Call on the main thread (stop reads `process` there).
    func start(node: String, boardDir: URL) throws -> Process {
        let logs = boardHome.appendingPathComponent("logs")
        try FileManager.default.createDirectory(at: logs, withIntermediateDirectories: true)
        let logFile = logs.appendingPathComponent("app-server.log")
        if !FileManager.default.fileExists(atPath: logFile.path) { FileManager.default.createFile(atPath: logFile.path, contents: nil) }
        let log = try FileHandle(forWritingTo: logFile)
        log.seekToEndOfFile()
        let process = Process()
        process.executableURL = URL(fileURLWithPath: node)
        process.arguments = [boardDir.appendingPathComponent("server/server.mjs").path]
        process.currentDirectoryURL = boardDir
        var env = ProcessInfo.processInfo.environment
        env["PORT"] = String(port)
        // linear, gh and t3 live here; an app started from the Dock gets a short PATH.
        let dirs = [URL(fileURLWithPath: node).deletingLastPathComponent().path, "/opt/homebrew/bin", "/usr/local/bin", "\(NSHomeDirectory())/.t3/bin", "/usr/bin", "/bin"]
        env["PATH"] = (dirs + [env["PATH"] ?? ""]).joined(separator: ":")
        process.environment = env
        process.standardOutput = log
        process.standardError = log
        try process.run()
        self.process = process
        return process
    }

    func waitUntilUp(_ process: Process, seconds: Double) -> Bool {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            if answers() { return true }
            if !process.isRunning { return false }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return false
    }

    /// Call on the main thread.
    func stop() {
        guard let process, process.isRunning else { return }
        process.terminate()
        process.waitUntilExit()
    }

    private func run(_ path: String, _ args: [String]) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = args
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do { try process.run() } catch { return nil }
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { return nil }
        let text = String(data: pipe.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return text?.isEmpty == false ? text : nil
    }
}

// ---------- the login item ----------

/// The board's login item (`bin/t3-board install`): a LaunchAgent that keeps the repo's server running on the
/// default port. After a restart the app can open before launchd has even loaded it; starting the app's own copy
/// then takes the port, and the login item fails ("port already in use") until the app quits, so the board ran the
/// app's older copy for days (2026-12-04 and 2026-12-09). So the app waits for it, stops waiting as soon as a run
/// of it fails, and hands the port back when its own copy is running and the login item wants to run.
struct LoginItem {
    let label: String
    /// Its file; `T3_BOARD_APP_LOGIN_ITEM` points checks at a test one.
    static let file = URL(fileURLWithPath: env["T3_BOARD_APP_LOGIN_ITEM"] ?? "\(NSHomeDirectory())/Library/LaunchAgents/com.t3-board.server.plist")
    /// How long to wait for it to answer; launchd retries a failed start after 10 s (ThrottleInterval).
    static let wait = Double(env["T3_BOARD_APP_LOGIN_WAIT"] ?? "") ?? 30
    /// Within 5 minutes of logging in, a login item that is not loaded yet is waited for too: launchd may not have
    /// loaded the user's agents when macOS reopens the app. Counted from loginwindow's start, not from boot (a Mac
    /// can sit at the FileVault or login screen for minutes). Later, not loaded means stopped on purpose
    /// (`t3-board stop` unloads it). `T3_BOARD_APP_JUST_STARTED=1|0` decides it for checks.
    static var justStarted: Bool {
        if let forced = env["T3_BOARD_APP_JUST_STARTED"] { return forced == "1" }
        guard let out = run("/bin/ps", ["-xo", "etime=,comm="], timeout: 3) else { return false }
        for line in out.split(separator: "\n") where line.hasSuffix("/loginwindow") || line.hasSuffix(" loginwindow") {
            // etime is [[dd-]hh:]mm:ss
            let field = line.split(separator: " ").first.map(String.init) ?? ""
            let dayParts = field.split(separator: "-")
            let days = dayParts.count == 2 ? Int(dayParts[0]) ?? 0 : 0
            let clock = (dayParts.last ?? "").split(separator: ":").compactMap { Int($0) }
            let seconds = clock.reduce(0) { $0 * 60 + $1 } + days * 86400
            return seconds < 300
        }
        return false
    }

    /// The login item, when its file is there and it serves this app's port (PORT in its environment, else 3774).
    static func installed() -> LoginItem? {
        guard let data = try? Data(contentsOf: file),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              let label = plist["Label"] as? String, !label.isEmpty else { return nil }
        let variables = plist["EnvironmentVariables"] as? [String: Any]
        let itsPort = (variables?["PORT"] as? String).flatMap { Int($0) } ?? (variables?["PORT"] as? Int) ?? 3774
        return itsPort == port ? LoginItem(label: label) : nil
    }

    /// What launchd says about it: loaded, running now, how many runs so far, how the last run ended.
    struct Status {
        var loaded = false, running = false, runs = 0, lastExit: Int? = nil, killed = false
        /// The last run ended badly: a non-zero exit (also "78: EX_CONFIG", when launchd cannot start it) or a signal.
        var lastRunFailed: Bool { (lastExit ?? 0) != 0 || killed }
    }

    private var target: String { "gui/\(getuid())/\(label)" }

    func status() -> Status {
        guard let text = launchctl(["print", target]) else { return Status() }
        var status = Status(loaded: true)
        // Only the service's own lines (one tab in); nested blocks repeat "state = ".
        for line in text.split(separator: "\n") where line.hasPrefix("\t") && !line.hasPrefix("\t\t") {
            let parts = line.dropFirst().components(separatedBy: " = ")
            guard parts.count == 2 else { continue }
            switch parts[0] {
            case "state": status.running = parts[1] == "running"
            case "runs": status.runs = Int(parts[1]) ?? 0
            case "last exit code": status.lastExit = Int(parts[1].prefix { $0 == "-" || $0.isNumber })
            case "last terminating signal": status.killed = true
            default: break
            }
        }
        return status
    }

    /// Starts it now if it is not running (launchd may be waiting out its 10 s between tries); a running one
    /// is left alone (no -k).
    /// False when launchctl failed or hung (it blocks for good when launchd cannot start the job).
    @discardableResult func kick() -> Bool { launchctl(["kickstart", target]) != nil }

    /// Waits until the board answers (true), or the login item cannot serve: not loaded (and the Mac did not just
    /// start), a run of it failed after this wait began, unloaded meanwhile, or `wait` seconds passed (false).
    /// `stillWanted` is checked between tries; when it says no, the wait ends with false.
    func waitUntilServing(_ server: Server, seconds: Double, stillWanted: () -> Bool) -> Bool {
        let until = Date().addingTimeInterval(seconds)
        var first = status()
        if !first.loaded && !LoginItem.justStarted { return false }
        var kicked = false
        while Date() < until {
            if server.answers() { return true }
            guard stillWanted() else { return false }
            let now = status()
            // 78 (EX_CONFIG): launchd cannot start it at all (its program or folder is gone).
            if now.loaded && !now.running && now.lastExit == 78 { return false }
            if now.loaded && !kicked {
                kicked = true
                first = now
                if !now.running { kick() }
            } else if kicked {
                if !now.loaded { return false }
                // A run that ended badly since the kick: launchd spawned it again (runs went up) or the one that
                // was running then has ended.
                if !now.running, now.lastRunFailed, now.runs > first.runs || first.running { return false }
            }
            Thread.sleep(forTimeInterval: 0.5)
        }
        return server.answers()
    }

    /// The login item's error log (StandardErrorPath), if its plist names one.
    static func errorLog() -> URL? {
        guard let data = try? Data(contentsOf: file),
              let plist = try? PropertyListSerialization.propertyList(from: data, format: nil) as? [String: Any],
              let path = plist["StandardErrorPath"] as? String else { return nil }
        return URL(fileURLWithPath: path)
    }

    /// True when the login item's last words were the board server's "port is already in use": it fails only
    /// because this app's copy holds the port, so handing the port back will work. Anything else (a broken
    /// checkout, a missing Node) is not a reason to stop a working board.
    static func blockedByPort() -> Bool {
        guard let url = errorLog(), let handle = try? FileHandle(forReadingFrom: url) else { return false }
        defer { try? handle.close() }
        let size = (try? handle.seekToEnd()) ?? 0
        try? handle.seek(toOffset: size > 2048 ? size - 2048 : 0)
        let tail = String(decoding: handle.readDataToEndOfFile(), as: UTF8.self)
        let last = tail.split(separator: "\n").last { !$0.trimmingCharacters(in: .whitespaces).isEmpty } ?? ""
        return last.contains("port is already in use")
    }

    private func launchctl(_ args: [String]) -> String? { LoginItem.run("/bin/launchctl", args, timeout: 5) }

    /// Runs a tool and returns its output when it exits 0 within `timeout` seconds (`launchctl kickstart` can
    /// block for good when launchd cannot start the job; it is stopped then).
    static func run(_ path: String, _ args: [String], timeout: Double) -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = args
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        let done = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in done.signal() }
        do { try process.run() } catch { return nil }
        var data = Data()
        let reader = DispatchQueue.global()
        let read = DispatchSemaphore(value: 0)
        reader.async { data = pipe.fileHandleForReading.readDataToEndOfFile(); read.signal() }
        if done.wait(timeout: .now() + timeout) == .timedOut {
            process.terminate()
            _ = done.wait(timeout: .now() + 1)
            return nil
        }
        guard read.wait(timeout: .now() + 2) == .success else { return nil }
        return process.terminationStatus == 0 ? String(decoding: data, as: UTF8.self) : nil
    }
}

// ---------- updates ----------

/// Updates from the GitHub releases of the board's repo (`T3BoardUpdateRepo` in Info.plist): read straight from
/// GitHub when the repo is public, else with `gh` (a private repo, for anyone signed in who can see it). A release holds T3-Board.zip and T3-Board.zip.sig: the
/// Ed25519 signature of the zip, checked against `T3BoardUpdateKey` before anything is replaced. Only release
/// builds (mac/release.sh) carry both keys; a copy built from source never updates itself.
/// For checks, `T3_BOARD_APP_UPDATE_DIR` names a folder holding version.txt, notes.md and the two files instead.
final class Updater {
    struct Release { let tag: String; let version: String; let notes: String }
    enum Failure: Error, CustomStringConvertible {
        case noGh, notSignedIn(String), badSignature, broken(String)
        var description: String {
            switch self {
            case .noGh: return "GitHub did not answer, and the gh command to ask it another way was not found (brew install gh, then gh auth login)."
            case .notSignedIn(let why): return "gh could not read the releases: \(why)"
            case .badSignature: return "The download's signature does not match. Nothing was changed."
            case .broken(let why): return why
            }
        }
    }

    let repo = Bundle.main.object(forInfoDictionaryKey: "T3BoardUpdateRepo") as? String ?? ""
    let publicKey = Bundle.main.object(forInfoDictionaryKey: "T3BoardUpdateKey") as? String ?? ""
    let localDir = env["T3_BOARD_APP_UPDATE_DIR"]
    var enabled: Bool { localDir != nil || (!repo.isEmpty && !publicKey.isEmpty) }
    static var version: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0" }

    var autoCheck: Bool {
        get { defaults.object(forKey: "autoCheckUpdates") as? Bool ?? true }
        set { defaults.set(newValue, forKey: "autoCheckUpdates") }
    }
    var skipped: String? {
        get { defaults.string(forKey: "skippedVersion") }
        set { defaults.set(newValue, forKey: "skippedVersion") }
    }

    /// "0.10.2" > "0.9.9".
    static func newer(_ a: String, than b: String) -> Bool {
        let x = a.split(separator: ".").map { Int($0) ?? 0 }, y = b.split(separator: ".").map { Int($0) ?? 0 }
        for i in 0..<max(x.count, y.count) {
            let l = i < x.count ? x[i] : 0, r = i < y.count ? y[i] : 0
            if l != r { return l > r }
        }
        return false
    }

    private func gh() -> String? {
        for path in ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"] where FileManager.default.isExecutableFile(atPath: path) { return path }
        return shell("/bin/zsh", ["-lc", "command -v gh"]).out
    }

    func latest() throws -> Release {
        if let dir = localDir {
            let version = (try? String(contentsOfFile: "\(dir)/version.txt", encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "0"
            return Release(tag: "v\(version)", version: version, notes: (try? String(contentsOfFile: "\(dir)/notes.md", encoding: .utf8)) ?? "")
        }
        // Public repo: GitHub's API answers without signing in.
        if let data = fetch("https://api.github.com/repos/\(repo)/releases/latest"),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any], let tag = json["tag_name"] as? String {
            return Release(tag: tag, version: tag.hasPrefix("v") ? String(tag.dropFirst()) : tag, notes: json["body"] as? String ?? "")
        }
        guard let gh = gh() else { throw Failure.noGh }
        let result = shell(gh, ["release", "view", "--repo", repo, "--json", "tagName,body"])
        guard let out = result.out, let json = try? JSONSerialization.jsonObject(with: Data(out.utf8)) as? [String: Any],
              let tag = json["tagName"] as? String else { throw Failure.notSignedIn(result.err.isEmpty ? "no answer" : result.err) }
        return Release(tag: tag, version: tag.hasPrefix("v") ? String(tag.dropFirst()) : tag, notes: json["body"] as? String ?? "")
    }

    /// Downloads, checks the signature, unpacks and puts the new app where this one is. Returns the app's path.
    func install(_ release: Release) throws -> URL {
        let work = FileManager.default.temporaryDirectory.appendingPathComponent("t3-board-update-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
        if let dir = localDir {
            for name in ["T3-Board.zip", "T3-Board.zip.sig"] {
                try FileManager.default.copyItem(atPath: "\(dir)/\(name)", toPath: work.appendingPathComponent(name).path)
            }
        } else if let zip = fetch("https://github.com/\(repo)/releases/download/\(release.tag)/T3-Board.zip", timeout: 300),
                  let sig = fetch("https://github.com/\(repo)/releases/download/\(release.tag)/T3-Board.zip.sig") {
            try zip.write(to: work.appendingPathComponent("T3-Board.zip"))
            try sig.write(to: work.appendingPathComponent("T3-Board.zip.sig"))
        } else {
            guard let gh = gh() else { throw Failure.noGh }
            let got = shell(gh, ["release", "download", release.tag, "--repo", repo, "--pattern", "T3-Board.zip", "--pattern", "T3-Board.zip.sig", "--dir", work.path, "--clobber"])
            guard got.status == 0 else { throw Failure.notSignedIn(got.err) }
        }
        let zip = work.appendingPathComponent("T3-Board.zip")
        guard let data = FileManager.default.contents(atPath: zip.path),
              let sigText = try? String(contentsOf: work.appendingPathComponent("T3-Board.zip.sig"), encoding: .utf8),
              let signature = Data(base64Encoded: sigText.trimmingCharacters(in: .whitespacesAndNewlines)),
              let keyData = Data(base64Encoded: publicKey),
              let key = try? Curve25519.Signing.PublicKey(rawRepresentation: keyData),
              key.isValidSignature(signature, for: data) else { throw Failure.badSignature }
        let unpacked = work.appendingPathComponent("unpacked")
        guard shell("/usr/bin/ditto", ["-x", "-k", zip.path, unpacked.path]).status == 0 else { throw Failure.broken("Could not unpack the update.") }
        let fresh = unpacked.appendingPathComponent("T3 Board.app")
        guard let info = Bundle(url: fresh)?.infoDictionary,
              info["CFBundleIdentifier"] as? String == Bundle.main.bundleIdentifier,
              let version = info["CFBundleShortVersionString"] as? String, version == release.version else {
            throw Failure.broken("The download is not T3 Board \(release.version).")
        }
        let here = Bundle.main.bundleURL
        _ = try FileManager.default.replaceItemAt(here, withItemAt: fresh)
        try? FileManager.default.removeItem(at: work)
        return here
    }

    /// The body of a 200 answer, or nil.
    private func fetch(_ address: String, timeout: Double = 20) -> Data? {
        guard let url = URL(string: address) else { return nil }
        var request = URLRequest(url: url)
        request.timeoutInterval = timeout
        request.setValue("T3BoardApp/\(Updater.version)", forHTTPHeaderField: "User-Agent")
        let done = DispatchSemaphore(value: 0)
        var body: Data?
        URLSession.shared.dataTask(with: request) { data, response, _ in
            if (response as? HTTPURLResponse)?.statusCode == 200 { body = data }
            done.signal()
        }.resume()
        _ = done.wait(timeout: .now() + timeout + 5)
        return body
    }

    private func shell(_ path: String, _ args: [String]) -> (status: Int32, out: String?, err: String) {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = args
        let out = Pipe(), err = Pipe()
        process.standardOutput = out
        process.standardError = err
        do { try process.run() } catch { return (-1, nil, error.localizedDescription) }
        let outData = out.fileHandleForReading.readDataToEndOfFile(), errData = err.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        let text = String(data: outData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let errText = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return (process.terminationStatus, text?.isEmpty == false ? text : nil, String(errText.prefix(300)))
    }
}

// ---------- what the app adds to the page ----------

// The page moves the window from its header and makes room for the window buttons; a class says it is in the app.
let pageScript = """
document.documentElement.classList.add('t3-mac-app');
const style = document.createElement('style');
style.textContent = `
  html.t3-mac-app .rail-head { padding-left: 84px; }
  html.t3-mac-app .rail-head, html.t3-mac-app .main-head, html.t3-mac-app .panel-head { -webkit-user-select: none; user-select: none; }
`;
document.documentElement.appendChild(style);
const HEADS = '.rail-head, .main-head, .panel-head, .t3-drag';
const CONTROLS = 'button, a, input, select, textarea, label, summary, [role="button"], [draggable="true"], [contenteditable="true"]';
document.addEventListener('mousedown', (event) => {
  if (event.button !== 0 || !(event.target instanceof Element)) return;
  if (!event.target.closest(HEADS) || event.target.closest(CONTROLS)) return;
  if (event.detail === 2) { window.webkit.messageHandlers.app.postMessage({ kind: 'zoom' }); return; }
  window.webkit.messageHandlers.app.postMessage({ kind: 'drag' });
}, true);
"""

// A small page of its own while the server starts, or when it cannot. `buttons`: (title, message kind) pairs.
func notice(title: String, text: String, request: String? = nil, buttons: [(String, String)] = []) -> String {
    let escape = { (s: String) in s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: "\"", with: "&quot;") }
    var button = request.map { r in
        "<p><button onclick='window.webkit.messageHandlers.app.postMessage({kind:\"copy\",text:this.dataset.r})' data-r=\"\(escape(r))\">Copy for your agent</button> <button onclick='window.webkit.messageHandlers.app.postMessage({kind:\"retry\"})'>Try again</button></p><p class=hint>Paste it into Claude Code or Codex; it sets this up. Then press Try again.</p>"
    } ?? ""
    if !buttons.isEmpty {
        button += "<p>" + buttons.map { "<button onclick='window.webkit.messageHandlers.app.postMessage({kind:this.dataset.k})' data-k=\"\(escape($0.1))\">\(escape($0.0))</button>" }.joined(separator: " ") + "</p>"
    }
    return """
    <!doctype html><meta charset=utf-8><style>
    :root { color-scheme: light dark; font: 14px -apple-system, system-ui, sans-serif; }
    body { margin: 0; height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; -webkit-user-select: none; }
    .box { max-width: 460px; padding: 24px; text-align: center; } h1 { font-size: 16px; } p { color: GrayText; line-height: 1.45; }
    .t3-drag { position: fixed; inset: 0 0 auto 0; height: 44px; }
    button { font: inherit; padding: 6px 12px; border-radius: 7px; border: 1px solid #8884; background: transparent; color: CanvasText; }
    button:first-child { border-color: #4a6cf7; color: #4a6cf7; font-weight: 600; } .hint { font-size: 12px; }
    </style><div class=t3-drag></div><div class=box><h1>\(escape(title))</h1><p>\(escape(text))</p>\(button)</div>
    """
}

// ---------- the window ----------

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    var window: NSWindow!
    var web: WKWebView!
    let server = Server()
    let updater = Updater()
    var updateTimer: Timer?
    // Handing the port back to the login item (see considerHandover).
    var handoverTimer: Timer?
    var handoverBusy = false
    var nextHandover = Date.distantPast
    var handoverBackoff: Double = 300
    /// The connect whose board page was loaded; a hand-back waits until the newest connect got that far.
    var pageAttempt = -1
    /// nil: this Mac's board (as always). Else another Mac's board, at this origin.
    var remote: URL? = BoardAddress.saved()
    /// Counts connects (main thread only). A connect still waiting when a newer one starts (another address, Try
    /// again) drops the rest of its steps: no server started, no notice, no cookie, no page.
    var attempt = 0

    /// A link the page may follow inside the app.
    func isOurs(_ url: URL) -> Bool {
        if let remote { return BoardAddress.sameOrigin(url, remote) }
        return url.host == "127.0.0.1" && url.port == port
    }

    /// Everything that leaves the board: the default browser, or the app the link names (t3code://).
    func openOutside(_ url: URL) {
        if let testLog { return appendLine(testLog, "open \(url.absoluteString)") } // for checks
        NSWorkspace.shared.open(url)
    }

    /// For checks only (T3_BOARD_APP_TEST_LOG): a line in the log, a snapshot of the page (and of a sheet over it)
    /// as <name>.png next to the log, or a normal quit.
    func testMessage(_ kind: String, _ text: String, log: String) {
        switch kind {
        case "log":
            appendLine(log, "log \(text)")
        case "snap":
            let name = text.filter { $0.isLetter || $0.isNumber || $0 == "-" }
            let dir = URL(fileURLWithPath: log).deletingLastPathComponent()
            web.takeSnapshot(with: nil) { [self] image, error in
                if let image, let tiff = image.tiffRepresentation, let png = NSBitmapImageRep(data: tiff)?.representation(using: .png, properties: [:]) {
                    try? png.write(to: dir.appendingPathComponent("\(name).png"))
                    appendLine(log, "snap \(name)")
                } else { appendLine(log, "snap failed \(error.map { "\($0)" } ?? "")") }
            }
            if let sheet = window.attachedSheet, let view = sheet.contentView, let rep = view.bitmapImageRepForCachingDisplay(in: view.bounds) {
                view.cacheDisplay(in: view.bounds, to: rep)
                try? rep.representation(using: .png, properties: [:])?.write(to: dir.appendingPathComponent("\(name)-sheet.png"))
                appendLine(log, "snap \(name)-sheet")
            }
        default:
            appendLine(log, "quit")
            NSApp.terminate(nil)
        }
    }

    func appendLine(_ path: String, _ line: String) {
        let data = Data((line + "\n").utf8)
        if let handle = FileHandle(forWritingAtPath: path) { handle.seekToEndOfFile(); handle.write(data); handle.closeFile() }
        else { FileManager.default.createFile(atPath: path, contents: data) }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        let handoverEvery = Double(env["T3_BOARD_APP_HANDOVER_EVERY"] ?? "") ?? 30 // seconds; for checks
        handoverTimer = Timer.scheduledTimer(withTimeInterval: handoverEvery, repeats: true) { [weak self] _ in self?.considerHandover() }
        if env["T3_BOARD_APP_APPEARANCE"] == "dark" { NSApp.appearance = NSAppearance(named: .darkAqua) } // for checks
        if env["T3_BOARD_APP_APPEARANCE"] == "light" { NSApp.appearance = NSAppearance(named: .aqua) }
        let config = WKWebViewConfiguration()
        // The default store keeps cookies across launches: the pairing cookie of another Mac's board lives there.
        config.websiteDataStore = .default()
        if let id = env["T3_BOARD_APP_DATA_STORE"].flatMap(UUID.init(uuidString:)) { // for checks: a store of its own
            if #available(macOS 14.0, *) { config.websiteDataStore = WKWebsiteDataStore(forIdentifier: id) } else { config.websiteDataStore = .nonPersistent() }
        }
        // The page tells the bug button which app version it runs in.
        config.applicationNameForUserAgent = "T3BoardApp/\(Updater.version)"
        config.userContentController.addUserScript(WKUserScript(source: pageScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        config.userContentController.add(self, name: "app")
        if let path = env["T3_BOARD_APP_TEST_SCRIPT"], let script = try? String(contentsOfFile: path, encoding: .utf8) { // for checks
            config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        }
        web = WKWebView(frame: .zero, configuration: config)
        web.navigationDelegate = self
        web.uiDelegate = self
        web.setValue(false, forKey: "drawsBackground")

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                          backing: .buffered, defer: false)
        window.title = "T3 Board"
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.minSize = NSSize(width: 720, height: 480)
        window.contentView = web
        window.delegate = self
        window.center()
        // A test copy (its own settings, or placed off screen) leaves the owner's saved window frame alone.
        if env["T3_BOARD_APP_DEFAULTS"] == nil && env["T3_BOARD_APP_ORIGIN"] == nil { window.setFrameAutosaveName("T3BoardMain") }
        if let origin = env["T3_BOARD_APP_ORIGIN"]?.split(separator: ",").compactMap({ Double($0) }), origin.count == 2 {
            // For checks: a place off the screen, and the app does not come to the front.
            window.setFrameOrigin(NSPoint(x: origin[0], y: origin[1]))
            window.orderFront(nil)
        } else {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        placeWindowButtons()
        connect()
        if env["T3_BOARD_APP_SHOW_ADDRESS"] == "1" { DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.chooseAddress(nil) } } // for checks
        // For checks: "<seconds>,<address>" switches to that address (as the sheet's Open does) that long after launch.
        if let switchTo = env["T3_BOARD_APP_SWITCH"]?.split(separator: ",", maxSplits: 1), switchTo.count == 2, let delay = Double(switchTo[0]) {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) {
                do { self.setAddress(try BoardAddress.parse(String(switchTo[1]), allowLocalhost: true)) }
                catch { if let testLog { self.appendLine(testLog, "refused \(error)") } }
            }
        }
        // A check a little after launch, then every six hours, unless switched off in the app menu.
        if updater.enabled {
            let firstCheck = Double(env["T3_BOARD_APP_FIRST_CHECK"] ?? "") ?? 20
            DispatchQueue.main.asyncAfter(deadline: .now() + firstCheck) { [self] in if updater.autoCheck { checkForUpdates(quietly: true) } }
            updateTimer = Timer.scheduledTimer(withTimeInterval: 6 * 3600, repeats: true) { [weak self] _ in
                guard let self, self.updater.autoCheck else { return }
                self.checkForUpdates(quietly: true)
            }
        }
    }

    // ---------- updates ----------

    @objc func checkForUpdatesNow(_ sender: Any?) { checkForUpdates(quietly: false) }

    @objc func toggleAutoCheck(_ sender: NSMenuItem) {
        updater.autoCheck.toggle()
        sender.state = updater.autoCheck ? .on : .off
    }

    /// `quietly`: the timed check says nothing unless there is something new (and not skipped).
    func checkForUpdates(quietly: Bool) {
        guard updater.enabled else {
            if !quietly { say("Version \(Updater.version), built from source", "This copy does not update itself. Get the release from the board's GitHub releases, or build it again with mac/build.sh.") }
            return
        }
        DispatchQueue.global().async { [self] in
            do {
                let release = try updater.latest()
                DispatchQueue.main.async { [self] in
                    guard Updater.newer(release.version, than: Updater.version) else {
                        if !quietly { say("T3 Board is up to date", "Version \(Updater.version) is the newest.") }
                        return
                    }
                    if quietly && updater.skipped == release.version { return }
                    offer(release)
                }
            } catch {
                guard !quietly else { return }
                DispatchQueue.main.async { [self] in
                    let alert = NSAlert()
                    alert.messageText = "Could not check for updates"
                    alert.informativeText = "\(error)"
                    alert.addButton(withTitle: "OK")
                    alert.addButton(withTitle: "Copy for your agent")
                    if alert.runModal() == .alertSecondButtonReturn {
                        copyText("The T3 Board Mac app cannot check for updates: \(error). It reads the releases of \(updater.repo) with the gh command. Please make sure gh is installed (`brew install gh`) and signed in to an account that can see that repo (`gh auth status`, else `gh auth login`; I finish the login in the browser). Check with `gh release view --repo \(updater.repo)`.")
                    }
                }
            }
        }
    }

    func offer(_ release: Updater.Release) {
        if env["T3_BOARD_APP_AUTO_INSTALL"] == "1" { return install(release) } // for checks: no dialog
        let alert = NSAlert()
        alert.messageText = "T3 Board \(release.version) is ready"
        let notes = release.notes.trimmingCharacters(in: .whitespacesAndNewlines)
        alert.informativeText = "You have \(Updater.version).\(notes.isEmpty ? "" : "\n\n" + String(notes.prefix(1200)))"
        alert.addButton(withTitle: "Install and Relaunch")
        alert.addButton(withTitle: "Later")
        alert.addButton(withTitle: "Skip This Version")
        switch alert.runModal() {
        case .alertFirstButtonReturn: install(release)
        case .alertThirdButtonReturn: updater.skipped = release.version
        default: break
        }
    }

    func install(_ release: Updater.Release) {
        web.loadHTMLString(notice(title: "Updating to \(release.version)…", text: "T3 Board relaunches by itself."), baseURL: nil)
        DispatchQueue.global().async { [self] in
            do {
                let app = try updater.install(release)
                DispatchQueue.main.async {
                    // Open the new copy once this one is gone.
                    let relaunch = Process()
                    relaunch.executableURL = URL(fileURLWithPath: "/bin/sh")
                    // The same T3_BOARD_* settings as this run (none in normal use).
                    let keep = env.filter { $0.key.hasPrefix("T3_BOARD_") }.flatMap { ["--env", "\($0.key)=\($0.value)"] }
                    relaunch.arguments = ["-c", "while kill -0 \(ProcessInfo.processInfo.processIdentifier) 2>/dev/null; do sleep 0.2; done; /usr/bin/open -n \"$0\" \"$@\"", app.path] + keep
                    try? relaunch.run()
                    NSApp.terminate(nil)
                }
            } catch {
                DispatchQueue.main.async { [self] in
                    if env["T3_BOARD_APP_AUTO_INSTALL"] == "1", let dir = updater.localDir {
                        try? "\(error)".write(toFile: "\(dir)/failed.txt", atomically: true, encoding: .utf8) // for checks
                    } else {
                        say("The update was not installed", "\(error)")
                    }
                    connect()
                }
            }
        }
    }

    func say(_ title: String, _ text: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = text
        alert.runModal()
    }

    func copyText(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    // The page's header is 44 points tall; the window buttons sit in its middle instead of the top 28 points.
    let headerHeight: CGFloat = 44

    func placeWindowButtons() {
        guard !window.styleMask.contains(.fullScreen),
              let close = window.standardWindowButton(.closeButton),
              let container = close.superview?.superview else { return }
        var frame = container.frame
        frame.size.height = headerHeight
        frame.origin.y = window.frame.height - headerHeight
        container.frame = frame
        for (index, kind) in [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].enumerated() {
            guard let button = window.standardWindowButton(kind) else { continue }
            button.setFrameOrigin(NSPoint(x: 14 + CGFloat(index) * 20, y: (headerHeight - button.frame.height) / 2))
        }
    }

    func windowDidResize(_ notification: Notification) { placeWindowButtons() }
    func windowDidExitFullScreen(_ notification: Notification) { placeWindowButtons() }
    func windowDidBecomeKey(_ notification: Notification) { placeWindowButtons() }

    /// Use a running board, or start this app's own copy; then let the page in with the key and open it.
    /// With another Mac's address: only open that address (its locked page pairs the app once).
    func connect() {
        attempt += 1
        let mine = attempt
        trace("connect \(mine) \(remote.map(BoardAddress.label) ?? "this Mac")")
        if let remote { return connectRemote(remote, attempt: mine) }
        // Still the newest connect, and still this Mac. Read on the main thread only.
        let current = { [unowned self] in attempt == mine && remote == nil }
        web.loadHTMLString(notice(title: "Starting T3 Board…", text: "One moment."), baseURL: nil)
        DispatchQueue.global().async { [self] in
            if !server.answers(), let item = LoginItem.installed(), item.status().loaded || LoginItem.justStarted {
                // Right after a restart the login item can still be loading or starting: wait for it rather than
                // take its port. A failed run of it ends the wait at once.
                trace("connect \(mine) waits for the login item")
                show(notice(title: "Starting T3 Board…", text: "Waiting for the board's login item (at most \(Int(LoginItem.wait)) seconds)."), if: current)
                var dropped = false
                let up = item.waitUntilServing(server, seconds: LoginItem.wait) {
                    let wanted = DispatchQueue.main.sync(execute: current)
                    if !wanted { dropped = true }
                    return wanted
                }
                if dropped { return trace("connect \(mine) dropped: no wait") }
                trace(up ? "connect \(mine) uses the login item" : "connect \(mine) login item did not answer")
            }
            if !server.answers() {
                let (node, problem) = server.findNode()
                guard let node else {
                    return show(notice(title: "T3 Board needs Node 24 or newer", text: "\(problem ?? "Node was not found"). Install it (brew install node), then press Try again.",
                                       request: "T3 Board (a Mac app) needs Node 24 or newer and did not find it: \(problem ?? "not found"). Please install it with Homebrew (`brew install node`; install Homebrew first if it is missing), check with `node -v`, then tell me to press Try again in the app."), if: current)
                }
                guard let boardDir = Bundle.main.resourceURL?.appendingPathComponent("board"),
                      FileManager.default.fileExists(atPath: boardDir.appendingPathComponent("server/server.mjs").path) else {
                    return show(notice(title: "This copy of T3 Board is incomplete", text: "The board's files are missing from the app. Build it again with mac/build.sh."), if: current)
                }
                // Started on the main thread, and only while this connect is current: a switch to another Mac
                // during findNode starts nothing. A copy already started by an earlier connect is waited for, not doubled.
                var failure: String?
                let process: Process? = DispatchQueue.main.sync {
                    guard current() else { trace("connect \(mine) dropped: no server start"); return nil }
                    if let running = server.process, running.isRunning { return running }
                    trace("connect \(mine) starts the server")
                    do { return try server.start(node: node, boardDir: boardDir) } catch { failure = error.localizedDescription; return nil }
                }
                if let failure { return show(notice(title: "T3 Board could not start", text: failure), if: current) }
                guard let process else { return } // switched meanwhile
                guard server.waitUntilUp(process, seconds: 15) else {
                    let logPath = boardHome.appendingPathComponent("logs/app-server.log").path
                    return show(notice(title: "T3 Board did not start", text: "See \(logPath).",
                                       request: "The T3 Board Mac app could not start its server. Please read the end of `\(logPath)`, fix the cause (T3 Code must be installed and opened once; Node 24 or newer), and tell me to press Try again in the app."), if: current)
                }
            }
            let key = waitForKey()
            DispatchQueue.main.async { [self] in
                guard current() else { return trace("connect \(mine) dropped: no cookie, no page") } // switched meanwhile
                guard let key else {
                    web.loadHTMLString(notice(title: "T3 Board has no key file", text: "\(boardHome.path)/local-key is missing; the page will ask for a pairing code.",
                                              request: "The T3 Board Mac app cannot read `~/.t3-board/local-key`. Please check that the board server runs (`curl -s http://127.0.0.1:\(port)/`) and that the file exists; do not print its contents. Then tell me to press Try again."), baseURL: nil)
                    return
                }
                letIn(key: key) { [self] in
                    if current() { pageAttempt = mine; web.load(URLRequest(url: base)) } else { trace("connect \(mine) dropped: no page") }
                }
            }
        }
    }

    /// While this app runs its own copy of the server and the login item keeps failing only because that copy
    /// holds the port (loaded, not running, its error log ends on "port is already in use"), give the port back:
    /// stop the copy, let the login item start, connect again. Only once the newest connect has loaded the board,
    /// so no connect is in flight. If the login item does not come up, connect again (the app's copy) and try
    /// later: 5 min, doubling to an hour.
    func considerHandover() {
        guard !handoverBusy, remote == nil, pageAttempt == attempt, let own = server.process, own.isRunning,
              Date() >= nextHandover, let item = LoginItem.installed() else { return }
        handoverBusy = true
        let mine = attempt
        DispatchQueue.global().async { [self] in
            let status = item.status()
            guard status.loaded, !status.running, status.lastExit == 1, LoginItem.blockedByPort(),
                  DispatchQueue.main.sync(execute: { () -> Bool in
                      guard attempt == mine && remote == nil && server.process === own && pageAttempt == attempt else { return false }
                      if own.isRunning { own.terminate() }
                      return true
                  }) else {
                return DispatchQueue.main.async { self.handoverBusy = false }
            }
            trace("hands the port to the login item")
            own.waitUntilExit()
            let up = item.waitUntilServing(server, seconds: LoginItem.wait) { true }
            DispatchQueue.main.async { [self] in
                handoverBusy = false
                if up {
                    trace("the login item took over")
                    handoverBackoff = 300
                } else {
                    trace("the login item did not take over")
                    nextHandover = Date().addingTimeInterval(handoverBackoff)
                    handoverBackoff = min(handoverBackoff * 2, 3600)
                }
                // Either way load the board again from whatever now serves it (the login item, or the app's copy).
                if remote == nil { connect() }
            }
        }
    }

    /// Shows a notice page, unless `current` says the connect that made it is no longer the newest.
    func show(_ html: String, if current: @escaping () -> Bool = { true }) {
        DispatchQueue.main.async { if current() { self.web.loadHTMLString(html, baseURL: nil) } else { self.trace("notice dropped") } }
    }

    /// For checks: what a connect did, in the test log.
    func trace(_ line: String) { if let testLog { appendLine(testLog, line) } }

    // ---------- another Mac's board ----------

    func connectRemote(_ address: URL, attempt mine: Int) {
        let host = BoardAddress.label(address)
        web.loadHTMLString(notice(title: "Opening the board at \(host)…", text: "One moment."), baseURL: nil)
        DispatchQueue.global().async { [self] in
            let status = httpStatus(of: address, timeout: 10)
            DispatchQueue.main.async { [self] in
                guard attempt == mine, remote == address else { return } // switched meanwhile
                if let status, status < 500 { web.load(URLRequest(url: address)) } else { showUnreachable(address, status: status) }
            }
        }
    }

    func showUnreachable(_ address: URL, status: Int?, detail: String? = nil) {
        let host = BoardAddress.label(address)
        let title = status == nil ? "The board at \(host) does not answer" : "The board at \(host) is not running"
        let text = status.map { "\(host) answers (\($0)), but the board does not run there. Start it on that Mac, then press Try again." }
            ?? "Check that the other Mac is awake and runs the board, and that Tailscale is connected on both Macs.\(detail.map { " (\($0))" } ?? "")"
        web.loadHTMLString(notice(title: title, text: text, buttons: [("Try again", "retry"), ("Use this Mac", "local")]), baseURL: nil)
    }

    /// Saves the address (nil: this Mac) and opens the board there.
    func setAddress(_ address: URL?) {
        if let address { defaults.set(address.absoluteString, forKey: BoardAddress.key) } else { defaults.removeObject(forKey: BoardAddress.key) }
        remote = address
        if address != nil { server.stop() } // the copy this app started for this Mac is not needed now
        connect()
    }

    @objc func chooseAddress(_ sender: Any?) { askAddress(typed: remote?.absoluteString ?? "", problem: nil) }

    func askAddress(typed: String, problem: String?) {
        if window.isMiniaturized { window.deminiaturize(nil) }
        let alert = NSAlert()
        alert.messageText = "Board Address"
        let now = remote.map { "Now: \(BoardAddress.label($0))." } ?? "Now: this Mac."
        alert.informativeText = (problem.map { "\($0)\n\n" } ?? "") + "\(now) To show the board of another Mac, type its Tailscale address. The board there asks for a pairing code once."
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 320, height: 24))
        field.placeholderString = "https://other-mac.your-tailnet.ts.net"
        field.stringValue = typed
        alert.accessoryView = field
        alert.addButton(withTitle: "Open")
        alert.addButton(withTitle: "Use This Mac")
        alert.addButton(withTitle: "Cancel")
        alert.window.initialFirstResponder = field
        alert.beginSheetModal(for: window) { [self] response in
            switch response {
            case .alertFirstButtonReturn:
                do { setAddress(try BoardAddress.parse(field.stringValue)) } catch {
                    DispatchQueue.main.async { self.askAddress(typed: field.stringValue, problem: "\(error)") }
                }
            case .alertSecondButtonReturn:
                setAddress(nil)
            default:
                break
            }
        }
    }

    /// The key the server keeps for this Mac (it writes it on its first start).
    func waitForKey() -> String? {
        let file = boardHome.appendingPathComponent("local-key")
        for _ in 0..<25 {
            if let text = try? String(contentsOf: file, encoding: .utf8) {
                let key = text.trimmingCharacters(in: .whitespacesAndNewlines)
                if !key.isEmpty { return key }
            }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return nil
    }

    /// The same cookie a browser gets when it is let in, set straight in this app's own cookie store.
    func letIn(key: String, then: @escaping () -> Void) {
        let properties: [HTTPCookiePropertyKey: Any] = [
            .name: "t3board_key", .value: key, .domain: "127.0.0.1", .path: "/",
            .expires: Date().addingTimeInterval(365 * 86400), HTTPCookiePropertyKey("HttpOnly"): "TRUE",
            .sameSitePolicy: HTTPCookieStringPolicy.sameSiteStrict,
        ]
        guard let cookie = HTTPCookie(properties: properties) else { then(); return }
        web.configuration.websiteDataStore.httpCookieStore.setCookie(cookie, completionHandler: then)
    }

    // Links: the board stays here; everything else goes to the default browser or to the app it names.
    // With another Mac's address, the board is exactly that origin.
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.allow) }
        if isOurs(url) || url.scheme == "about" || url.scheme == "data" { return decisionHandler(.allow) }
        openOutside(url)
        decisionHandler(.cancel)
    }

    // target=_blank and window.open: never a second web view, always outside.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if isOurs(url) { webView.load(action.request) } else { openOutside(url) }
        }
        return nil
    }

    // Another Mac's address that stops answering (asleep, offline, board stopped): a notice, not WebKit's error.
    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse, decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        if let remote, response.isForMainFrame, let http = response.response as? HTTPURLResponse, http.statusCode >= 500,
           let url = http.url, BoardAddress.sameOrigin(url, remote) {
            decisionHandler(.cancel)
            DispatchQueue.main.async { self.showUnreachable(remote, status: http.statusCode) }
            return
        }
        decisionHandler(response.canShowMIMEType ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard let remote else { return }
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled { return }
        if failure.domain == "WebKitErrorDomain" && failure.code == 102 { return } // cancelled by this app
        if let url = failure.userInfo[NSURLErrorFailingURLErrorKey] as? URL, !BoardAddress.sameOrigin(url, remote) { return }
        showUnreachable(remote, status: nil, detail: failure.localizedDescription)
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = NSAlert()
        alert.messageText = message
        alert.addButton(withTitle: "OK")
        alert.addButton(withTitle: "Cancel")
        alert.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any], let kind = body["kind"] as? String else { return }
        switch kind {
        case "drag":
            if let event = NSApp.currentEvent, event.type == .leftMouseDown || event.type == .leftMouseDragged { window.performDrag(with: event) }
        case "zoom":
            window.zoom(nil)
        case "copy":
            copyText(body["text"] as? String ?? "")
        case "retry":
            connect()
        case "local":
            // Only from the app's own notice page ("Use this Mac"), never from a board's page.
            if web.url == nil || web.url?.scheme == "about" { setAddress(nil) }
        case "log", "snap", "quit":
            if let testLog { testMessage(kind, body["text"] as? String ?? "", log: testLog) }
        default:
            break
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { server.stop() }

    @objc func reloadPage(_ sender: Any?) {
        if let remote {
            if let url = web.url, BoardAddress.sameOrigin(url, remote) { web.reload() } else { connect() }
            return
        }
        if web.url?.host == "127.0.0.1" { web.reload() } else { connect() }
    }
    @objc func openInBrowser(_ sender: Any?) { openOutside(remote ?? base) }

    func buildMenu() {
        let main = NSMenu()
        func submenu(_ title: String, _ items: [NSMenuItem]) {
            let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
            let menu = NSMenu(title: title)
            items.forEach(menu.addItem)
            item.submenu = menu
            main.addItem(item)
        }
        func entry(_ title: String, _ action: Selector?, _ key: String, _ mods: NSEvent.ModifierFlags = .command) -> NSMenuItem {
            let item = NSMenuItem(title: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = mods
            return item
        }
        let auto = entry("Check Automatically", #selector(toggleAutoCheck(_:)), "")
        auto.state = updater.autoCheck ? .on : .off
        submenu("T3 Board", [
            entry("About T3 Board", #selector(NSApplication.orderFrontStandardAboutPanel(_:)), ""),
            entry("Check for Updates…", #selector(checkForUpdatesNow(_:)), ""),
            auto,
            .separator(),
            entry("Board Address…", #selector(chooseAddress(_:)), ""),
            .separator(),
            entry("Hide T3 Board", #selector(NSApplication.hide(_:)), "h"),
            entry("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            .separator(),
            entry("Quit T3 Board", #selector(NSApplication.terminate(_:)), "q"),
        ])
        submenu("Edit", [
            entry("Undo", Selector(("undo:")), "z"),
            entry("Redo", Selector(("redo:")), "z", [.command, .shift]),
            .separator(),
            entry("Cut", #selector(NSText.cut(_:)), "x"),
            entry("Copy", #selector(NSText.copy(_:)), "c"),
            entry("Paste", #selector(NSText.paste(_:)), "v"),
            entry("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        submenu("View", [
            entry("Reload", #selector(reloadPage(_:)), "r"),
            entry("Open in Browser", #selector(openInBrowser(_:)), "o", [.command, .shift]),
            .separator(),
            entry("Enter Full Screen", #selector(NSWindow.toggleFullScreen(_:)), "f", [.command, .control]),
        ])
        submenu("Window", [
            entry("Close", #selector(NSWindow.performClose(_:)), "w"),
            entry("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"),
            entry("Zoom", #selector(NSWindow.performZoom(_:)), ""),
        ])
        NSApp.mainMenu = main
    }
}

// For checks: what the Board Address box makes of a typed address, then quit.
if let typed = env["T3_BOARD_APP_CHECK_ADDRESS"] {
    do { print(try BoardAddress.parse(typed)?.absoluteString ?? "this Mac") } catch { print("refused: \(error)") }
    exit(0)
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
