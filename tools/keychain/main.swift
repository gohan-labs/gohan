// jarvis-keychain — store one secret in the macOS login Keychain WITHOUT putting it in a process
// argument (PLAN_CALENDAR review #4: `security add-generic-password -w <secret>` is visible to `ps`).
//   jarvis-keychain set <service> <account>     the secret is read from stdin
//   jarvis-keychain get <service> <account>     the secret is written to stdout (exit 2 = not found)
//   jarvis-keychain delete <service> <account>
// The item's access list holds this binary only; a rebuilt (re-signed) binary makes macOS ask once.
import Foundation
import Security

func fail(_ msg: String, _ code: Int32 = 1) -> Never {
    FileHandle.standardError.write((msg + "\n").data(using: .utf8)!)
    exit(code)
}

let args = CommandLine.arguments
guard args.count == 4 else { fail("usage: jarvis-keychain set|get|delete <service> <account>") }
let (cmd, service, account) = (args[1], args[2], args[3])
let base: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]

switch cmd {
case "set":
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard !data.isEmpty, data.count < 64 * 1024 else { fail("empty or oversized secret on stdin") }
    SecItemDelete(base as CFDictionary)
    var add = base
    add[kSecValueData as String] = data
    add[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly // never in iCloud Keychain or backups
    add[kSecAttrLabel as String] = "Jarvis — \(service)"
    let st = SecItemAdd(add as CFDictionary, nil)
    if st != errSecSuccess { fail("SecItemAdd failed: \(st)") }
case "get":
    var q = base
    q[kSecReturnData as String] = true
    q[kSecMatchLimit as String] = kSecMatchLimitOne
    var out: AnyObject?
    let st = SecItemCopyMatching(q as CFDictionary, &out)
    if st == errSecItemNotFound { fail("not found", 2) }
    if st != errSecSuccess { fail("SecItemCopyMatching failed: \(st)") }
    FileHandle.standardOutput.write(out as! Data)
case "delete":
    let st = SecItemDelete(base as CFDictionary)
    if st != errSecSuccess && st != errSecItemNotFound { fail("SecItemDelete failed: \(st)") }
default:
    fail("unknown command \(cmd)")
}
