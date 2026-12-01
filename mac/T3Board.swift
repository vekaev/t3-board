// T3 Board as a Mac app: one window with the board's page in WebKit, and the board server kept running
// while the app is open. No browser and no pairing code: the app lets itself in with the board's key file.
//
// - A board already answering on 127.0.0.1:3774 (the login item from `bin/t3-board install`) is used as it is.
//   Otherwise the app starts its own copy of the server (Contents/Resources/board) with the Mac's Node, and stops
//   it when the app quits.
// - Links that leave the board open in the default browser; t3code:// links go to T3 Code.
// - The header of the page moves the window, as a title bar does.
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

    func start(node: String, boardDir: URL) throws {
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
    }

    func waitUntilUp(seconds: Double) -> Bool {
        let until = Date().addingTimeInterval(seconds)
        while Date() < until {
            if answers() { return true }
            if let process, !process.isRunning { return false }
            Thread.sleep(forTimeInterval: 0.2)
        }
        return false
    }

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
        get { UserDefaults.standard.object(forKey: "autoCheckUpdates") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "autoCheckUpdates") }
    }
    var skipped: String? {
        get { UserDefaults.standard.string(forKey: "skippedVersion") }
        set { UserDefaults.standard.set(newValue, forKey: "skippedVersion") }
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

// A small page of its own while the server starts, or when it cannot.
func notice(title: String, text: String, request: String? = nil) -> String {
    let escape = { (s: String) in s.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;").replacingOccurrences(of: "\"", with: "&quot;") }
    let button = request.map { r in
        "<p><button onclick='window.webkit.messageHandlers.app.postMessage({kind:\"copy\",text:this.dataset.r})' data-r=\"\(escape(r))\">Copy for your agent</button> <button onclick='window.webkit.messageHandlers.app.postMessage({kind:\"retry\"})'>Try again</button></p><p class=hint>Paste it into Claude Code or Codex; it sets this up. Then press Try again.</p>"
    } ?? ""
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

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        if env["T3_BOARD_APP_APPEARANCE"] == "dark" { NSApp.appearance = NSAppearance(named: .darkAqua) } // for checks
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        // The page tells the bug button which app version it runs in.
        config.applicationNameForUserAgent = "T3BoardApp/\(Updater.version)"
        config.userContentController.addUserScript(WKUserScript(source: pageScript, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
        config.userContentController.add(self, name: "app")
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
        window.setFrameAutosaveName("T3BoardMain")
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
    func connect() {
        web.loadHTMLString(notice(title: "Starting T3 Board…", text: "One moment."), baseURL: nil)
        DispatchQueue.global().async { [self] in
            if !server.answers() {
                let (node, problem) = server.findNode()
                guard let node else {
                    return show(notice(title: "T3 Board needs Node 24 or newer", text: "\(problem ?? "Node was not found"). Install it (brew install node), then press Try again.",
                                       request: "T3 Board (a Mac app) needs Node 24 or newer and did not find it: \(problem ?? "not found"). Please install it with Homebrew (`brew install node`; install Homebrew first if it is missing), check with `node -v`, then tell me to press Try again in the app."))
                }
                guard let boardDir = Bundle.main.resourceURL?.appendingPathComponent("board"),
                      FileManager.default.fileExists(atPath: boardDir.appendingPathComponent("server/server.mjs").path) else {
                    return show(notice(title: "This copy of T3 Board is incomplete", text: "The board's files are missing from the app. Build it again with mac/build.sh."))
                }
                do { try server.start(node: node, boardDir: boardDir) } catch {
                    return show(notice(title: "T3 Board could not start", text: error.localizedDescription))
                }
                guard server.waitUntilUp(seconds: 15) else {
                    let logPath = boardHome.appendingPathComponent("logs/app-server.log").path
                    return show(notice(title: "T3 Board did not start", text: "See \(logPath).",
                                       request: "The T3 Board Mac app could not start its server. Please read the end of `\(logPath)`, fix the cause (T3 Code must be installed and opened once; Node 24 or newer), and tell me to press Try again in the app."))
                }
            }
            let key = waitForKey()
            DispatchQueue.main.async { [self] in
                guard let key else {
                    web.loadHTMLString(notice(title: "T3 Board has no key file", text: "\(boardHome.path)/local-key is missing; the page will ask for a pairing code.",
                                              request: "The T3 Board Mac app cannot read `~/.t3-board/local-key`. Please check that the board server runs (`curl -s http://127.0.0.1:\(port)/`) and that the file exists; do not print its contents. Then tell me to press Try again."), baseURL: nil)
                    return
                }
                letIn(key: key) { self.web.load(URLRequest(url: base)) }
            }
        }
    }

    func show(_ html: String) { DispatchQueue.main.async { self.web.loadHTMLString(html, baseURL: nil) } }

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
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.allow) }
        let ours = url.host == "127.0.0.1" && url.port == port
        if ours || url.scheme == "about" || url.scheme == "data" { return decisionHandler(.allow) }
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    // target=_blank and window.open: never a second web view, always outside.
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if url.host == "127.0.0.1" && url.port == port { webView.load(action.request) } else { NSWorkspace.shared.open(url) }
        }
        return nil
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
        default:
            break
        }
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) { server.stop() }

    @objc func reloadPage(_ sender: Any?) { if web.url?.host == "127.0.0.1" { web.reload() } else { connect() } }
    @objc func openInBrowser(_ sender: Any?) { NSWorkspace.shared.open(base) }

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

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
