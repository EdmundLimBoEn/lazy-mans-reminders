import Foundation

/// A JWT minted a moment ago can reach the API a hair before the API's clock reaches its
/// `iat`. PostgREST then answers 401 (PGRST303, "JWT issued at future"). Treating that as a
/// finished session signed Edmund out the instant he signed in, so reads wait and retry first.
enum MacClockSkewRetry {
    static let attempts = 3
    static let delay: Duration = .milliseconds(1500)

    static func isRetryable(_ error: Error) -> Bool {
        guard let error = error as? ReminderStore.StoreError else { return false }
        if case .requestFailed(401) = error { return true }
        return false
    }

    static func run<T>(
        attempts: Int = MacClockSkewRetry.attempts,
        delay: Duration = MacClockSkewRetry.delay,
        _ operation: () async throws -> T
    ) async throws -> T {
        var remaining = max(1, attempts)
        while true {
            do {
                return try await operation()
            } catch {
                remaining -= 1
                guard remaining > 0, isRetryable(error) else { throw error }
                try await Task.sleep(for: delay)
            }
        }
    }
}
