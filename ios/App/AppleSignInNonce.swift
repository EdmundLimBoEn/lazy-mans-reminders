import Foundation
import Security

@MainActor
final class AppleSignInNonce {
    private var pending: Result<String, Error>?

    func prepare(randomByte: (UnsafeMutablePointer<UInt8>) -> OSStatus = {
        SecRandomCopyBytes(kSecRandomDefault, 1, $0)
    }) -> String? {
        pending = nil
        let charset = Array("0123456789ABCDEFGHIJKLMNOPQRSTUVXYZabcdefghijklmnopqrstuvwxyz-._")
        var result = ""
        while result.count < 32 {
            var random: UInt8 = 0
            let status = randomByte(&random)
            guard status == errSecSuccess else {
                pending = .failure(NSError(domain: NSOSStatusErrorDomain, code: Int(status)))
                return nil
            }
            if random < charset.count {
                result.append(charset[Int(random)])
            }
        }
        pending = .success(result)
        return result
    }

    func complete(onFailure: (Error) -> Void, _ perform: (String) async -> Void) async {
        guard let attempt = pending else { return }
        pending = nil
        switch attempt {
        case .failure(let error): onFailure(error)
        case .success(let nonce): await perform(nonce)
        }
    }
}
