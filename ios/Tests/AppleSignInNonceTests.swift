import Foundation
import Security
import XCTest
@testable import LazyMansReminders

@MainActor
final class AppleSignInNonceTests: XCTestCase {
    func testRandomFailureDiscardsPreviousNonceAndSkipsCompletionUntilRetry() async throws {
        let nonce = AppleSignInNonce()
        let first = try XCTUnwrap(nonce.prepare { byte in
            byte.pointee = 0
            return errSecSuccess
        })
        XCTAssertFalse(first.isEmpty)

        var reads = 0
        XCTAssertNil(nonce.prepare { byte in
            reads += 1
            byte.pointee = 1
            return reads == 2 ? errSecNotAvailable : errSecSuccess
        })
        XCTAssertEqual(reads, 2)

        var exchanged: [String] = []
        var errors: [NSError] = []
        await nonce.complete(onFailure: { errors.append($0 as NSError) }) { exchanged.append($0) }
        XCTAssertTrue(exchanged.isEmpty)
        XCTAssertEqual(errors.map(\.code), [Int(errSecNotAvailable)])

        let retry = try XCTUnwrap(nonce.prepare { byte in
            byte.pointee = 2
            return errSecSuccess
        })
        XCTAssertNotEqual(first, retry)
        await nonce.complete(onFailure: { errors.append($0 as NSError) }) { exchanged.append($0) }
        XCTAssertEqual(exchanged, [retry])
        XCTAssertEqual(errors.count, 1)
    }
}
