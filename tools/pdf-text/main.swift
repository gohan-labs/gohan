// PLAN_BROWSER P2 — the text of a PDF, with macOS PDFKit, nothing else.
// Usage: pdf-text <file.pdf> <maxPages> <maxChars>
// Prints one JSON object: {"pages": N, "read": n, "text": [page texts…], "truncated": bool, "encrypted": bool, "title": metadata title}
// No network, no writes, no GUI; the caller runs it with a timeout in a sandbox that denies the network.
import Foundation
import PDFKit

func out(_ obj: [String: Any]) -> Never {
    let data = try! JSONSerialization.data(withJSONObject: obj, options: [])
    FileHandle.standardOutput.write(data)
    exit(0)
}
let args = CommandLine.arguments
guard args.count == 4, let maxPages = Int(args[2]), let maxChars = Int(args[3]) else {
    FileHandle.standardError.write("usage: pdf-text <file.pdf> <maxPages> <maxChars>\n".data(using: .utf8)!)
    exit(2)
}
guard let doc = PDFDocument(url: URL(fileURLWithPath: args[1])) else { out(["error": "not a PDF"]) }
if doc.isLocked { out(["pages": doc.pageCount, "read": 0, "text": [], "truncated": false, "encrypted": true, "title": ""]) }
let title = (doc.documentAttributes?[PDFDocumentAttribute.titleAttribute] as? String) ?? ""
var texts: [String] = []
var chars = 0
var truncated = false
let n = doc.pageCount
for i in 0..<min(n, maxPages) {
    let t = doc.page(at: i)?.string ?? ""
    if chars + t.count > maxChars {
        texts.append(String(t.prefix(max(0, maxChars - chars))))
        truncated = true
        break
    }
    texts.append(t)
    chars += t.count
}
if n > maxPages { truncated = true }
out(["pages": n, "read": texts.count, "text": texts, "truncated": truncated, "encrypted": false, "title": String(title.prefix(300))])
