// AppActivity — records WHICH APP IS IN FRONT and for how long, for the baseline metric
// (PLAN_APP_ACTIVITY.md, RFC-007). Started at login by a LaunchAgent; shows a menu-bar dot while it
// records. Asks macOS for NO permission: app names come from NSWorkspace, idle time from an input
// counter. No window titles, no screenshots, no keystrokes, no network.
//
//   --dir <abs path>      data/activity (0700). Writes raw/YYYY-MM-DD.jsonl (0600) and, from its
//                         menu only, control.json. Refuses relative paths, symlinks, foreign owners.
//   --idle-seconds N      idle threshold (default 300; tests shorten it)
//   --selftest            run a fixed scripted day through the real logic into --dir (no UI, no
//                         real apps, fake clock) — the contract fixture for the Node parser
//
// Interpretation (segments, buckets, Chrome sites) happens in Node (src/core/activity.ts).
import AppKit
import CoreGraphics
import Foundation

let VERSION = 1
let args = CommandLine.arguments
func arg(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}
func fail(_ msg: String) -> Never {
    FileHandle.standardError.write(Data("app-activity: \(msg)\n".utf8))
    exit(2)
}

// ---- what the engine needs from the world (real or scripted) ----
protocol Env: AnyObject {
    func now() -> Date
    func frontmost() -> (id: String, name: String)?
    func idleSeconds() -> Double
}

final class RealEnv: Env {
    func now() -> Date { Date() }
    func frontmost() -> (id: String, name: String)? {
        guard let a = NSWorkspace.shared.frontmostApplication else { return nil }
        return (a.bundleIdentifier ?? "?", a.localizedName ?? "?")
    }
    func idleSeconds() -> Double {
        CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: CGEventType(rawValue: ~0)!)
    }
}

// ---- the folder: absolute, a real directory, ours ----
func checkDir(_ p: String, create: Bool) {
    var st = stat()
    if lstat(p, &st) != 0 {
        guard create, mkdir(p, 0o700) == 0, lstat(p, &st) == 0 else { fail("cannot use \(p)") }
    }
    if (st.st_mode & S_IFMT) == S_IFLNK { fail("\(p) is a symlink") }
    if (st.st_mode & S_IFMT) != S_IFDIR { fail("\(p) is not a directory") }
    if st.st_uid != getuid() { fail("\(p) is not owned by this user") }
    if st.st_mode & 0o077 != 0 { chmod(p, 0o700) }
}

final class Engine {
    enum State: Equatable { case off, paused(Date), front(String), idle, sleep, lock, screenOff, away }
    struct Control: Equatable { var on: Bool; var until: Date? }

    let env: Env
    let dir: String
    let idleThreshold: Double
    var state: State = .off
    var control: Control? = nil
    var app: (id: String, name: String)? = nil
    var frontAt = Date.distantPast
    var lastHb = Date.distantPast
    var lastRetention = Date.distantPast
    var lastDay: String? = nil
    var started = false // "start" (process boundary) written once, at the first recording moment
    var iconVisible: Bool? = nil
    var onChange: (() -> Void)? = nil // UI refresh hook

    static let ignored: Set<String> = ["com.apple.loginwindow", "com.speakingpractice.appactivity"]

    init(env: Env, dir: String, idleThreshold: Double) {
        self.env = env; self.dir = dir; self.idleThreshold = idleThreshold
    }

    var raw: String { dir + "/raw" }
    var controlPath: String { dir + "/control.json" }
    var recording: Bool { switch state { case .off, .paused: return false; default: return true } }

    // ---- time formats (local time, offset included) ----
    func iso(_ d: Date) -> String {
        let f = ISO8601DateFormatter()
        f.timeZone = .current
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: d)
    }
    func day(_ d: Date) -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX"); f.timeZone = .current; f.dateFormat = "yyyy-MM-dd"
        return f.string(from: d)
    }

    // ---- writing: open–append–close per line (a deleted file is recreated cleanly) ----
    func append(_ obj: [String: Any], day d: String) {
        checkDir(raw, create: true)
        guard var data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys, .withoutEscapingSlashes]) else { return }
        data.append(0x0A)
        let fd = open(raw + "/\(d).jsonl", O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return }
        data.withUnsafeBytes { _ = write(fd, $0.baseAddress, $0.count) }
        close(fd)
    }

    /// The current state as an event, so every day file is readable on its own (review R2).
    func stateEvent() -> [String: Any]? {
        switch state {
        case .front: return app.map { ["ev": "front", "app": $0.id, "name": $0.name] }
        case .idle: return ["ev": "idle"]
        case .sleep: return ["ev": "sleep"]
        case .lock: return ["ev": "lock"]
        case .screenOff: return ["ev": "screenoff"]
        case .away: return ["ev": "away"]
        case .paused(let u): return ["ev": "pause", "until": iso(u)]
        case .off: return nil
        }
    }

    /// Before anything changes: if the day rolled over (or today's file was deleted), write the
    /// state we were in, so every day file is readable on its own (review R2).
    func rollDay() {
        let t = env.now()
        let d = day(t)
        guard let last = lastDay else { return }
        let newDay = last != d
        guard newDay || access(raw + "/\(d).jsonl", F_OK) != 0, var carry = stateEvent() else { return }
        let at = newDay ? Calendar.current.startOfDay(for: t) : t
        if carry["ev"] as? String == "idle" { carry["since"] = iso(at) }
        carry["t"] = iso(at)
        carry["carry"] = true
        append(carry, day: d)
        lastDay = d
    }

    func emit(_ ev: String, _ extra: [String: Any] = [:]) {
        let t = env.now()
        lastDay = day(t)
        var obj = extra
        obj["t"] = iso(t)
        obj["ev"] = ev
        append(obj, day: lastDay!)
    }

    // ---- control.json: re-read on every tick, whatever its mtime (review R5); invalid = off ----
    func readControl() -> Control {
        guard let attrs = try? FileManager.default.attributesOfItem(atPath: controlPath),
              attrs[.type] as? FileAttributeType == .typeRegular,
              let size = attrs[.size] as? Int, size <= 4096,
              let data = FileManager.default.contents(atPath: controlPath),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let on = obj["enabled"] as? Bool else { return Control(on: false, until: nil) }
        var until: Date? = nil
        if let u = obj["pausedUntil"] {
            if u is NSNull { until = nil }
            else if let s = u as? String, let d = parseIso(s) { until = d }
            else { return Control(on: false, until: nil) }
        }
        return Control(on: on, until: until)
    }
    func parseIso(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }
    func writeControl(on: Bool, until: Date?) {
        let obj: [String: Any] = ["enabled": on, "pausedUntil": until.map { iso($0) } ?? NSNull(), "updatedAt": iso(env.now()), "by": "menu"]
        guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]) else { return }
        let tmp = dir + "/.control.\(getpid()).tmp"
        let fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return }
        data.withUnsafeBytes { _ = write(fd, $0.baseAddress, $0.count) }
        close(fd)
        rename(tmp, controlPath)
        tick()
    }

    /// Apply the control file. Returns false when not recording.
    @discardableResult
    func applyControl() -> Bool {
        rollDay()
        let c = readControl()
        let now = env.now()
        let effective: State = !c.on ? .off : (c.until.map { $0 > now } ?? false) ? .paused(c.until!) : .front("")
        control = c
        func begin(_ ev: String) {
            if started { emit(ev) } else { started = true; emit("start", ["v": VERSION]) }
        }
        switch (effective, state) {
        case (.off, .off): break // off: write nothing at all
        case (.off, _): emit("off"); state = .off; app = nil
        case (.paused(let u), .paused(let v)) where u == v: break
        case (.paused(let u), let s):
            if s == .off && !started { started = true; emit("start", ["v": VERSION]) }
            state = .paused(u); app = nil; emit("pause", ["until": iso(u)])
        case (.front, .off):
            begin("on"); state = .front(""); app = nil; noteFront(force: true)
        case (.front, .paused):
            emit("resume"); state = .front(""); app = nil; noteFront(force: true)
        default: break
        }
        onChange?()
        return recording
    }

    // ---- foreground app ----
    func noteFront(force: Bool = false, _ given: (id: String, name: String)? = nil) {
        guard let a = given ?? env.frontmost(), !Engine.ignored.contains(a.id) else { return }
        let id = a.id.range(of: "^[A-Za-z0-9.\\-]{1,155}$", options: .regularExpression) != nil ? a.id : "?"
        let name = String(a.name.prefix(80))
        if !force, case .front = state, app?.id == id { return }
        app = (id, name); state = .front(id); frontAt = env.now()
        emit("front", ["app": id, "name": name])
    }

    func activated(_ a: (id: String, name: String)) {
        guard applyControl() else { return }
        if case .front = state { noteFront(a) }
    }

    /// Every 5 s: control, idle, the poll backstop, heartbeat, retention, icon visibility.
    func tick() {
        let now = env.now()
        if now.timeIntervalSince(lastRetention) >= 3600 { retention(); lastRetention = now } // regardless of state (R9)
        guard applyControl() else { return }
        let idle = env.idleSeconds()
        switch state {
        case .front:
            if idle >= idleThreshold {
                let since = max(now.addingTimeInterval(-idle), frontAt)
                state = .idle
                emit("idle", ["since": iso(since)])
            } else {
                noteFront()
            }
        case .idle, .lock, .screenOff:
            // input again (also covers a missed unlock notification), unless the lock screen is in front
            if idle < idleThreshold, let a = env.frontmost(), !Engine.ignored.contains(a.id) {
                emit("active"); state = .front(""); app = nil; noteFront(force: true)
            }
        default: break
        }
        if recording, now.timeIntervalSince(lastHb) >= 60 { lastHb = now; emit("hb") }
    }

    // sleep / wake / lock / unlock / screen / user switch
    func away(_ ev: String, _ s: State) {
        guard applyControl() else { return }
        if state == s { return }
        state = s; app = nil
        emit(ev)
    }
    func back(_ ev: String, from s: State) {
        guard applyControl() else { return }
        guard state == s else { return }
        emit(ev); state = .front(""); noteFront(force: true)
    }

    func iconVisibility(_ v: Bool) {
        guard recording, v != iconVisible else { return }
        iconVisible = v
        emit("icon", ["visible": v])
    }

    /// Raw files older than 30 days go; only our own file names are touched.
    func retention() {
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: raw) else { return }
        let cutoff = day(Calendar.current.date(byAdding: .day, value: -30, to: env.now())!)
        for n in names where n.range(of: "^\\d{4}-\\d{2}-\\d{2}\\.jsonl$", options: .regularExpression) != nil {
            if String(n.prefix(10)) < cutoff { unlink(raw + "/" + n) }
        }
    }
}

// ---- arguments ----
guard let dir = arg("--dir"), dir.hasPrefix("/") else { fail("--dir <absolute path> required") }
let idleThreshold = Double(arg("--idle-seconds") ?? "300") ?? 300
checkDir(dir, create: true)
checkDir(dir + "/raw", create: true)

// ---- selftest: a scripted day through the real engine (fake clock, fake apps) ----
final class ScriptEnv: Env {
    var t: Date
    var app: (id: String, name: String)? = ("com.apple.Notes", "Notes")
    var idle: Double = 0
    init(_ start: Date) { t = start }
    func now() -> Date { t }
    func frontmost() -> (id: String, name: String)? { app }
    func idleSeconds() -> Double { idle }
    func step(_ s: Double) { t = t.addingTimeInterval(s) }
}

if args.contains("--selftest") {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX"); f.timeZone = .current; f.dateFormat = "yyyy-MM-dd HH:mm:ss"
    let env = ScriptEnv(f.date(from: "2026-10-30 09:00:00")!)
    let e = Engine(env: env, dir: dir, idleThreshold: idleThreshold)
    func control(_ json: String) { FileManager.default.createFile(atPath: e.controlPath, contents: Data(json.utf8), attributes: [.posixPermissions: 0o600]) }
    let wechat = (id: "com.tencent.xinWeChat", name: "WeChat")
    let mail = (id: "com.apple.mail", name: "Mail")

    // retention fixtures: one too old, one exactly at the edge (kept)
    FileManager.default.createFile(atPath: e.raw + "/2026-09-29.jsonl", contents: Data("{}\n".utf8))
    FileManager.default.createFile(atPath: e.raw + "/2026-09-30.jsonl", contents: Data("{}\n".utf8))

    e.tick()                                            // no control file → off: writes nothing
    control(#"{"enabled":true}"#)
    e.tick()                                            // start + front Notes + hb
    env.step(3); env.app = wechat; e.activated(wechat)  // front WeChat
    env.step(1); e.activated(wechat)                    // same app: nothing
    env.step(1); e.activated((id: "com.apple.loginwindow", name: "loginwindow")) // ignored
    env.step(5); env.app = mail; e.tick()               // missed notification: poll finds Mail
    env.step(400); env.idle = 400; e.tick()             // idle since Mail came to front (clamped)
    env.step(5); env.idle = 1; e.tick()                 // active + front Mail
    env.step(60); env.idle = 0; e.away("sleep", .sleep)
    env.step(3600); e.back("wake", from: .sleep)        // wake + front Mail (+ hb on next tick)
    e.tick()
    env.step(10); e.away("lock", .lock)
    env.step(5); env.app = (id: "com.apple.loginwindow", name: "loginwindow"); env.idle = 1; e.tick() // lock screen in front: stays locked
    env.step(5); env.app = mail; e.back("unlock", from: .lock)
    env.step(10); control(#"{"enabled":true,"pausedUntil":"2026-10-30T12:00:00.000+08:00"}"#); e.tick() // pause
    env.step(5); env.app = wechat; e.activated(wechat)  // paused: nothing
    env.step(60); e.tick()                              // paused: no hb
    env.t = f.date(from: "2026-10-30 12:00:05")!; e.tick() // pause expired → resume + front WeChat + hb
    env.step(5)
    control(#"{"enabled":true,"pausedUntil":"2026-10-30T23:59:59.000+08:00"}"#); e.tick() // pause …
    control(#"{"enabled":false}"#); e.tick()            // … then off within the same second: still seen (R5)
    env.step(5); e.activated(mail)                       // off: nothing
    env.step(60); e.tick()
    control(#"{"enabled":true}"#); env.step(5); env.app = mail; e.tick() // on + front Mail
    env.step(60); e.tick()                              // hb
    control("not json"); env.step(5); e.tick()          // invalid → off (fail closed)
    control(#"{"enabled":true,"pausedUntil":42}"#); env.step(5); e.tick() // wrong type → still off
    control(#"{"enabled":true}"#); env.step(5); e.tick() // on + front Mail
    env.t = f.date(from: "2026-10-31 00:00:30")!; env.app = wechat; e.tick() // new day: carry Mail at 00:00, then front WeChat, hb
    env.step(60); e.tick()                              // hb
    env.t = f.date(from: "2026-11-01 08:00:00")!; e.tick() // another day: carry WeChat at 00:00 + hb
    env.step(60); unlink(e.raw + "/2026-11-01.jsonl"); e.tick() // today deleted: carry at now + hb
    env.step(3600); e.tick()                            // retention (hourly), hb
    e.iconVisibility(false); e.iconVisibility(false); e.iconVisibility(true)
    exit(0)
}

// ---- the real thing: an accessory app with a menu-bar dot ----
final class Agent: NSObject, NSApplicationDelegate {
    let engine: Engine
    var item: NSStatusItem? = nil
    init(_ e: Engine) { engine = e }

    func applicationDidFinishLaunching(_ n: Notification) {
        let ws = NSWorkspace.shared.notificationCenter
        ws.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
            guard let a = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else { return }
            self?.engine.activated((a.bundleIdentifier ?? "?", a.localizedName ?? "?"))
        }
        let pairs: [(Notification.Name, (Engine) -> Void)] = [
            (NSWorkspace.willSleepNotification, { $0.away("sleep", .sleep) }),
            (NSWorkspace.didWakeNotification, { $0.back("wake", from: .sleep) }),
            (NSWorkspace.screensDidSleepNotification, { $0.away("screenoff", .screenOff) }),
            (NSWorkspace.screensDidWakeNotification, { $0.back("screenon", from: .screenOff) }),
            (NSWorkspace.sessionDidResignActiveNotification, { $0.away("away", .away) }),
            (NSWorkspace.sessionDidBecomeActiveNotification, { $0.back("back", from: .away) }),
        ]
        for (name, f) in pairs { ws.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in if let e = self?.engine { f(e) } } }
        let dn = DistributedNotificationCenter.default()
        dn.addObserver(forName: .init("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in self?.engine.away("lock", .lock) }
        dn.addObserver(forName: .init("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in self?.engine.back("unlock", from: .lock) }

        engine.onChange = { [weak self] in self?.refresh() }
        engine.tick()
        Timer.scheduledTimer(withTimeInterval: 5, repeats: true) { [weak self] _ in
            self?.engine.tick()
            self?.checkIcon()
        }
    }

    func refresh() {
        let recording = engine.recording
        if case .off = engine.state {
            if let i = item { NSStatusBar.system.removeStatusItem(i); item = nil }
            return
        }
        if item == nil {
            item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
            item?.button?.toolTip = "Jarvis · App 使用记录"
        }
        item?.button?.title = recording ? "●" : "○"
        let m = NSMenu()
        let head = NSMenuItem(title: recording ? "Jarvis 正在记录：前台 App 和时间（不记内容）" : "Jarvis 今天暂停记录", action: nil, keyEquivalent: "")
        head.isEnabled = false
        m.addItem(head)
        m.addItem(.separator())
        if recording { m.addItem(withTitle: "今天暂停", action: #selector(pauseToday), keyEquivalent: "").target = self }
        else { m.addItem(withTitle: "恢复记录", action: #selector(resume), keyEquivalent: "").target = self }
        m.addItem(withTitle: "关闭自动记录", action: #selector(turnOff), keyEquivalent: "").target = self
        m.addItem(.separator())
        m.addItem(withTitle: "打开设置…", action: #selector(openSettings), keyEquivalent: "").target = self
        item?.menu = m
    }

    /// The dot can be hidden by the notch or the user's menu-bar settings (review R6): log it.
    func checkIcon() {
        // occlusionState of the menu-bar window reads "not visible" on macOS 26 even when the dot is
        // shown (checked live 2026-10-30) — use: not hidden by the user, window shown, inside a screen
        // A crowded menu bar puts new items BEHIND THE NOTCH (author's Mac, 2026-10-30): the frame is
        // inside the screen but between the two auxiliary top areas → hidden.
        guard let i = item, let w = i.button?.window else { return }
        let f = w.frame
        let onScreen = NSScreen.screens.contains { s in
            guard s.frame.contains(f) else { return false }
            if let l = s.auxiliaryTopLeftArea, let r = s.auxiliaryTopRightArea, f.maxX > l.maxX, f.minX < r.minX { return false }
            return true
        }
        engine.iconVisibility(i.isVisible && w.isVisible && onScreen)
    }

    @objc func pauseToday() {
        let midnight = Calendar.current.date(byAdding: .day, value: 1, to: Calendar.current.startOfDay(for: Date()))!
        engine.writeControl(on: true, until: midnight)
    }
    @objc func resume() { engine.writeControl(on: true, until: nil) }
    @objc func turnOff() { engine.writeControl(on: false, until: nil) }
    @objc func openSettings() { NSWorkspace.shared.open(URL(string: "http://localhost:4321/?settings=1")!) }
}

let nsApp = NSApplication.shared
nsApp.setActivationPolicy(.accessory)
let agent = Agent(Engine(env: RealEnv(), dir: dir, idleThreshold: idleThreshold))
nsApp.delegate = agent
nsApp.run()
