// CalendarDay — reads ONE local day of Apple Calendar events for the nightly wiki
// (PLAN_M4_2.md §3.1b). Packaged as a background .app (LSUIElement) and launched with
// `open`, so macOS attributes the Calendar permission to THIS app — the same whether the
// author runs it from Terminal or launchd runs it at 23:00.
//
//   --status                     → {"ok":true,"status":"fullAccess|denied|notDetermined|…"}
//   --request-access             → asks macOS once (the author clicks Allow), then --status
//   --day YYYY-MM-DD             → {"ok":true,"status":…,"events":[{id,calendar,title,start,end,allDay}]}
//   --notes                      → also each event's notes, ONLY for events the author organised
//   --out <file>                 → write the JSON there (required: `open` drops stdout)
//
// Privacy: titles + times + calendar name; no attendees or locations. Notes only with --notes
// (author opt-in) and only when the author is the organiser — an accepted invite's notes are
// the organiser's text (PLAN_M4_2 §13 E1, review 13-5). Links, dial-ins and passcodes stripped.
import EventKit
import Foundation

let args = CommandLine.arguments
func arg(_ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}

func statusName(_ s: EKAuthorizationStatus) -> String {
    switch s {
    case .fullAccess: return "fullAccess"
    case .writeOnly: return "writeOnly"
    case .denied: return "denied"
    case .restricted: return "restricted"
    case .notDetermined: return "notDetermined"
    @unknown default: return "unknown"
    }
}

func emit(_ obj: [String: Any]) -> Never {
    let data = (try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys])) ?? Data("{\"ok\":false}".utf8)
    if let out = arg("--out") {
        try? data.write(to: URL(fileURLWithPath: out), options: .atomic)
    } else {
        FileHandle.standardOutput.write(data)
    }
    exit(0)
}

let store = EKEventStore()

if args.contains("--request-access") {
    var done = false
    store.requestFullAccessToEvents { _, _ in done = true }
    while !done { RunLoop.main.run(until: Date().addingTimeInterval(0.2)) }
}

let status = statusName(EKEventStore.authorizationStatus(for: .event))
guard let day = arg("--day") else { emit(["ok": true, "status": status]) }
guard status == "fullAccess" else { emit(["ok": false, "status": status, "error": "no calendar access"]) }

let parse = DateFormatter()
parse.locale = Locale(identifier: "en_US_POSIX")
parse.timeZone = .current
parse.dateFormat = "yyyy-MM-dd"
guard let start = parse.date(from: day), let end = Calendar.current.date(byAdding: .day, value: 1, to: start) else {
    emit(["ok": false, "status": status, "error": "bad --day"])
}
let wantNotes = args.contains("--notes")
func cleanNotes(_ raw: String) -> String {
    var t = raw
    let patterns = [
        "https?://\\S+", "www\\.\\S+",                                       // links
        "(?i)(pass(code|word)?|pwd|pin|密码)\\s*[:：=]?\\s*\\S+",              // passcodes
        "(?i)(meeting id|会议号|dial[- ]?in)[^\\n]*",                            // dial-in lines
        "\\+?\\d[\\d ()-]{8,}\\d",                                             // phone numbers
    ]
    for p in patterns { t = t.replacingOccurrences(of: p, with: "", options: .regularExpression) }
    t = t.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces)
    return String(t.prefix(600))
}
let iso = ISO8601DateFormatter()
iso.formatOptions = [.withInternetDateTime]
let events = store.events(matching: store.predicateForEvents(withStart: start, end: end, calendars: nil))
    .sorted { $0.startDate < $1.startDate }
    .map { e -> [String: Any] in
        var o: [String: Any] = [
            "id": e.eventIdentifier ?? e.calendarItemIdentifier,
            "calendar": e.calendar?.title ?? "",
            "title": e.title ?? "",
            "start": iso.string(from: e.startDate),
            "end": iso.string(from: e.endDate),
            "allDay": e.isAllDay,
        ]
        let mine = e.organizer == nil || e.organizer?.isCurrentUser == true
        if wantNotes, mine, let n = e.notes, !n.isEmpty { o["notes"] = cleanNotes(n) }
        return o
    }
emit(["ok": true, "status": status, "events": events])
