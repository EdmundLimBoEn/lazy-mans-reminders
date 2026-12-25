import Foundation
import XCTest
@testable import NotepadMac

final class MacClockSkewRetryTests: XCTestCase {
    private struct Other: Error {}

    private final class Counter {
        var calls = 0
    }

    func testRetriesAFreshTokenRejectionThenSucceeds() async throws {
        let counter = Counter()
        let value = try await MacClockSkewRetry.run(attempts: 3, delay: .milliseconds(1)) {
            counter.calls += 1
            if counter.calls < 3 { throw ReminderStore.StoreError.requestFailed(401) }
            return "ok"
        }
        XCTAssertEqual(value, "ok")
        XCTAssertEqual(counter.calls, 3)
    }

    func testGivesUpAfterTheLastAttemptSoARealEndedSessionStillSignsOut() async {
        let counter = Counter()
        do {
            _ = try await MacClockSkewRetry.run(attempts: 3, delay: .milliseconds(1)) { () -> Int in
                counter.calls += 1
                throw ReminderStore.StoreError.requestFailed(401)
            }
            XCTFail("Expected the 401 to surface")
        } catch {
            XCTAssertTrue(MacClockSkewRetry.isRetryable(error))
        }
        XCTAssertEqual(counter.calls, 3)
    }

    func testOtherErrorsAreNotRetried() async {
        let counter = Counter()
        let errors: [Error] = [
            ReminderStore.StoreError.requestFailed(500), ReminderStore.StoreError.signedOut, Other()
        ]
        for error in errors {
            counter.calls = 0
            do {
                _ = try await MacClockSkewRetry.run(attempts: 3, delay: .milliseconds(1)) { () -> Int in
                    counter.calls += 1
                    throw error
                }
                XCTFail("Expected an error")
            } catch {}
            XCTAssertEqual(counter.calls, 1)
        }
    }

    func testCancellationDuringTheWaitIsNotSwallowed() async {
        let task = Task {
            try await MacClockSkewRetry.run(attempts: 3, delay: .seconds(30)) { () -> Int in
                throw ReminderStore.StoreError.requestFailed(401)
            }
        }
        try? await Task.sleep(for: .milliseconds(50))
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
    }
}
