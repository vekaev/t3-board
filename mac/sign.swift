// The update signing key: an Ed25519 key kept in the login keychain (service "t3-board-update-key").
//   swift mac/sign.swift public        print the public key (base64); makes the key the first time
//   swift mac/sign.swift sign <file>   print the file's signature (base64)
// Release builds carry the public key (T3BoardUpdateKey); the app installs an update only when the zip's
// signature checks out. Lose the private key and installed copies can't update any more: back it up with
//   security find-generic-password -s t3-board-update-key -w   (store the output somewhere safe and private)
import CryptoKit
import Foundation
import Security

let service = "t3-board-update-key"

func stored() -> Data? {
    let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecReturnData as String: true]
    var item: CFTypeRef?
    guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess, let data = item as? Data,
          let text = String(data: data, encoding: .utf8) else { return nil }
    return Data(base64Encoded: text.trimmingCharacters(in: .whitespacesAndNewlines))
}

func key() -> Curve25519.Signing.PrivateKey {
    if let raw = stored(), let key = try? Curve25519.Signing.PrivateKey(rawRepresentation: raw) { return key }
    let key = Curve25519.Signing.PrivateKey()
    let add: [String: Any] = [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service,
                              kSecAttrAccount as String: "t3-board", kSecAttrLabel as String: "T3 Board update signing key",
                              kSecValueData as String: Data(key.rawRepresentation.base64EncodedString().utf8)]
    let status = SecItemAdd(add as CFDictionary, nil)
    guard status == errSecSuccess else { FileHandle.standardError.write(Data("could not save the key (\(status))\n".utf8)); exit(1) }
    FileHandle.standardError.write(Data("Made a new update signing key in the login keychain (\(service)). Back it up.\n".utf8))
    return key
}

let args = CommandLine.arguments.dropFirst()
switch args.first {
case "public":
    print(key().publicKey.rawRepresentation.base64EncodedString())
case "sign":
    guard let path = args.dropFirst().first, let data = FileManager.default.contents(atPath: path) else { print("usage: sign <file>"); exit(2) }
    print(try key().signature(for: data).base64EncodedString())
default:
    print("usage: swift mac/sign.swift public | sign <file>"); exit(2)
}
