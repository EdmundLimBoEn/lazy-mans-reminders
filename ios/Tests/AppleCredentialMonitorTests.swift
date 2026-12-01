import AuthenticationServices
import Supabase
import XCTest
@testable import LazyMansReminders

@MainActor
final class AppleCredentialMonitorTests: XCTestCase {
    private let sessionID = UUID()
    private func user(id: UUID = UUID(), provider: String = "apple",
                      subject: AnyJSON? = .string("apple-subject"),
                      identityID: UUID = UUID()) -> User {
        let now = Date(timeIntervalSince1970: 1_700_000_000)
        return User(id: id, appMetadata: [:], userMetadata: [:], aud: "authenticated",
                    createdAt: now, updatedAt: now,
                    identities: [UserIdentity(id: "provider-id", identityId: identityID,
                                              userId: id, identityData: subject.map { ["sub": $0] } ?? [:],
                                              provider: provider, createdAt: now,
                                              lastSignInAt: now, updatedAt: now)])
    }

    func testDecodesSupabaseAppleSubjectAsJSONstring() throws {
        let accountID = UUID()
        let payload = """
        {"id":"provider-id","identity_id":"\(UUID().uuidString)",
         "user_id":"\(accountID.uuidString)","provider":"apple",
         "identity_data":{"sub":"opaque-apple-sub"}}
        """.data(using: .utf8)!
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        let identity = try decoder.decode(UserIdentity.self, from: payload)
        var account = user(id: accountID)
        account.identities = [identity]
        XCTAssertEqual(AppleCredentialMonitor.Identity.from(user: account, sessionID: sessionID)?.subject, "opaque-apple-sub")
    }

    func testVerifiedRevokedAndNotFoundPermitCurrentAccountCleanup() async throws {
        for state in [ASAuthorizationAppleIDProvider.CredentialState.revoked, .notFound] {
            var queried: [String] = []
            let monitor = AppleCredentialMonitor { subject in
                queried.append(subject)
                return state
            }
            let account = user()
            monitor.update(user: account, sessionID: sessionID)
            let result = await monitor.verifiedRevocation()
            let check = try XCTUnwrap(result)
            XCTAssertTrue(monitor.isCurrent(check, user: account, sessionID: sessionID))
            XCTAssertEqual(queried, ["apple-subject"])
        }
    }

    func testAuthorizedAndTransferredPreserveSession() async {
        for state in [ASAuthorizationAppleIDProvider.CredentialState.authorized, .transferred] {
            let monitor = AppleCredentialMonitor { _ in state }
            monitor.update(user: user(), sessionID: sessionID)
            let result = await monitor.verifiedRevocation()
            XCTAssertNil(result)
        }
    }

    func testTransientErrorPreservesSessionAndAllowsRetry() async {
        var attempts = 0
        let monitor = AppleCredentialMonitor { _ in
            attempts += 1
            if attempts == 1 { throw URLError(.notConnectedToInternet) }
            return .revoked
        }
        monitor.update(user: user(), sessionID: sessionID)
        let first = await monitor.verifiedRevocation()
        let retry = await monitor.verifiedRevocation()
        XCTAssertNil(first)
        XCTAssertNotNil(retry)
        XCTAssertEqual(attempts, 2)
    }

    func testNonAppleMissingAndMalformedSubjectsNeverQueryApple() async {
        var calls = 0
        let monitor = AppleCredentialMonitor { _ in
            calls += 1
            return .revoked
        }
        let accounts: [User?] = [nil, user(provider: "email"), user(provider: "google"),
                                 user(subject: nil), user(subject: .integer(42)),
                                 user(subject: .string("  "))]
        for account in accounts {
            monitor.update(user: account, sessionID: sessionID)
            let result = await monitor.verifiedRevocation()
            XCTAssertNil(result)
        }
        XCTAssertEqual(calls, 0)
    }

    func testAppleAmongLinkedIdentitiesUsesSubjectRatherThanSupabaseIDs() async {
        var account = user(provider: "email")
        account.identities?.append(contentsOf: user(id: account.id, subject: .string("opaque-apple-sub")).identities!)
        var queried: String?
        let monitor = AppleCredentialMonitor { subject in
            queried = subject
            return .authorized
        }
        monitor.update(user: account, sessionID: sessionID, loginProvider: "apple")
        _ = await monitor.verifiedRevocation()
        XCTAssertEqual(queried, "opaque-apple-sub")
    }

    func testLinkedGoogleEmailAndAmbiguousRestorationPreserveAlternateLogin() async {
        var account = user()
        account.identities?.append(contentsOf: user(id: account.id, provider: "google").identities!)
        account.identities?.append(contentsOf: user(id: account.id, provider: "email").identities!)
        // Original-signup metadata and identity timestamps deliberately still favor Apple.
        account.appMetadata["provider"] = .string("apple")
        var calls = 0
        let monitor = AppleCredentialMonitor { _ in calls += 1; return .notFound }
        for provider in ["google", "email", nil] as [String?] {
            monitor.update(user: account, sessionID: sessionID, loginProvider: provider)
            let result = await monitor.verifiedRevocation()
            XCTAssertNil(result)
        }
        XCTAssertEqual(calls, 0)
        monitor.update(user: account, sessionID: sessionID, loginProvider: "apple")
        let appleResult = await monitor.verifiedRevocation()
        XCTAssertNotNil(appleResult)
    }

    func testAppleResultInvalidatedByAlternateLoginOnSameLinkedAccount() async throws {
        var account = user()
        account.identities?.append(contentsOf: user(id: account.id, provider: "google").identities!)
        let monitor = AppleCredentialMonitor { _ in .revoked }
        monitor.update(user: account, sessionID: sessionID, loginProvider: "apple")
        let result = await monitor.verifiedRevocation()
        let check = try XCTUnwrap(result)
        XCTAssertTrue(monitor.isCurrent(check, user: account, sessionID: sessionID, loginProvider: "apple"))
        monitor.update(user: account, sessionID: sessionID, loginProvider: "google")
        XCTAssertFalse(monitor.isCurrent(check, user: account, sessionID: sessionID, loginProvider: "google"))
    }

    func testKnownProviderContextSurvivesRotationButNotAnotherSession() throws {
        func token(_ sessionID: UUID) throws -> String {
            let data = try JSONSerialization.data(withJSONObject: ["session_id": sessionID.uuidString])
            let payload = data.base64EncodedString().replacingOccurrences(of: "=", with: "")
                .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
            return "header.\(payload).signature"
        }
        let id = UUID()
        let context = try XCTUnwrap(AppleCredentialMonitor.LoginContext(accessToken: token(id), provider: "email"))
        XCTAssertEqual(context.provider(accessToken: try token(id)), "email")
        XCTAssertNil(context.provider(accessToken: try token(UUID())))
        XCTAssertNil(AppleCredentialMonitor.LoginContext(accessToken: "invalid", provider: "apple"))
        XCTAssertNil(AppleCredentialMonitor.sessionID(accessToken: "header.e30.signature"))
    }

    private func linkedAccount() -> User {
        var account = user()
        account.identities?.append(contentsOf: user(id: account.id, provider: "google").identities!)
        account.appMetadata["provider"] = .string("apple")
        return account
    }

    private func accessToken(sessionID: UUID) throws -> String {
        let payload = try JSONEncoder().encode(["session_id": sessionID.uuidString])
            .base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        return "header.\(payload).signature"
    }

    private func restoredRevocation(key: String, token: String, account: User) async -> Bool {
        let restored = AppleCredentialMonitor.LoginContextStore(key: key)
        restored.reconcile(accessToken: token)
        let monitor = AppleCredentialMonitor { _ in .revoked }
        monitor.update(user: account, sessionID: AppleCredentialMonitor.sessionID(accessToken: token),
                       loginProvider: restored.provider(accessToken: token))
        return await monitor.verifiedRevocation() != nil
    }

    private final class FailingStorage: AuthLocalStorage, @unchecked Sendable {
        private let primaryKey: String
        private var values: [String: Data] = [:]
        var data: Data? {
            get { values[primaryKey] }
            set { values[primaryKey] = newValue }
        }
        var failReads = false
        var failWrites = false
        var failRemovals = false
        var removals = 0

        init(key: String = "lmr-interactive-login-context") {
            primaryKey = key
        }

        func retrieve(key: String) throws -> Data? {
            if failReads { throw URLError(.resourceUnavailable) }
            return values[key]
        }

        func store(key: String, value: Data) throws {
            if failWrites { throw URLError(.resourceUnavailable) }
            values[key] = value
        }

        func remove(key: String) throws {
            removals += 1
            if failRemovals { throw URLError(.resourceUnavailable) }
            values.removeValue(forKey: key)
        }
    }

    func testUnavailableReadPreservesRecordAndResumesLinkedAppleMonitoring() async throws {
        let storage = FailingStorage()
        let token = try accessToken(sessionID: sessionID)
        AppleCredentialMonitor.LoginContextStore(storage: storage).record(accessToken: token, provider: "apple")
        storage.failReads = true
        let restored = AppleCredentialMonitor.LoginContextStore(storage: storage)
        restored.reconcile(accessToken: token)
        XCTAssertNil(restored.provider(accessToken: token))
        XCTAssertEqual(storage.removals, 0)
        XCTAssertNotNil(storage.data)

        storage.failReads = false
        restored.reconcile(accessToken: token)
        let monitor = AppleCredentialMonitor { _ in .revoked }
        monitor.update(user: linkedAccount(), sessionID: sessionID,
                       loginProvider: restored.provider(accessToken: token))
        let revocation = await monitor.verifiedRevocation()
        XCTAssertNotNil(revocation)
    }

    func testUnavailableSDKSessionRetriesAfterUnlockAndResumesLinkedAppleMonitoring() async throws {
        let storage = FailingStorage()
        // The SDK also probes and removes legacy keys during session migration.
        let sdkStorage = FailingStorage(key: "sb-restore-test-auth-token")
        let token = try accessToken(sessionID: sessionID)
        let account = linkedAccount()
        let session = Session(accessToken: token, tokenType: "bearer", expiresIn: 3600,
                              expiresAt: Date().timeIntervalSince1970 + 3600,
                              refreshToken: "fixture-refresh", user: account)
        sdkStorage.data = try JSONEncoder().encode(session)
        XCTAssertNil(try sdkStorage.retrieve(key: "supabase.session"))
        AppleCredentialMonitor.LoginContextStore(storage: storage).record(accessToken: token, provider: "apple")
        storage.failReads = true
        sdkStorage.failReads = true
        let restored = AppleCredentialMonitor.LoginContextStore(storage: storage)
        let client = AuthSessionClient(supabaseURL: URL(string: "https://restore-test.invalid")!,
                                       supabaseKey: "eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYW5vbiJ9.test-signature", storage: sdkStorage,
                                       authFetch: { _ in throw URLError(.notConnectedToInternet) })
        let unavailable = await client.restoreSession()
        XCTAssertNil(unavailable)
        XCTAssertNil(client.auth.currentSession)
        restored.reconcile(accessToken: unavailable?.accessToken)
        XCTAssertEqual(storage.removals, 0)

        // Context becomes readable before the SDK session is available.
        storage.failReads = false
        let unlockAttempt = await client.restoreSession()
        XCTAssertNil(unlockAttempt)
        XCTAssertNil(client.auth.currentSession)
        restored.reconcile(accessToken: unlockAttempt?.accessToken)
        XCTAssertEqual(storage.removals, 0)
        XCTAssertNotNil(storage.data)

        sdkStorage.failReads = false
        let recovered = await client.restoreSession()
        let recoveredSession = try XCTUnwrap(recovered)
        XCTAssertEqual(recoveredSession.accessToken, token)
        XCTAssertEqual(client.auth.currentSession?.accessToken, token)
        XCTAssertNotNil(sdkStorage.data)
        restored.reconcile(accessToken: recoveredSession.accessToken)
        let monitor = AppleCredentialMonitor { _ in .revoked }
        monitor.update(user: recoveredSession.user, sessionID: sessionID,
                       loginProvider: restored.provider(accessToken: recoveredSession.accessToken))
        let revocation = await monitor.verifiedRevocation()
        XCTAssertNotNil(revocation)
    }

    func testExplicitSignOutClearsUnavailableContextWhenStorageRecovers() throws {
        let storage = FailingStorage()
        let token = try accessToken(sessionID: sessionID)
        AppleCredentialMonitor.LoginContextStore(storage: storage).record(accessToken: token, provider: "apple")
        storage.failReads = true
        storage.failRemovals = true
        let restored = AppleCredentialMonitor.LoginContextStore(storage: storage)
        restored.clear()
        XCTAssertNotNil(storage.data)
        storage.failReads = false
        storage.failRemovals = false
        restored.reconcile(accessToken: nil)
        XCTAssertNil(storage.data)
        XCTAssertNil(restored.provider(accessToken: token))
    }

    func testFailedWriteRetriesAndRestoredLinkedAppleSessionChecksCredential() async throws {
        let storage = FailingStorage()
        let token = try accessToken(sessionID: sessionID)
        let store = AppleCredentialMonitor.LoginContextStore(storage: storage)
        storage.failWrites = true
        store.record(accessToken: token, provider: "apple")
        store.reconcile(accessToken: token)
        XCTAssertNil(storage.data)
        XCTAssertEqual(store.provider(accessToken: token), "apple")

        storage.failWrites = false
        store.reconcile(accessToken: token)
        let restored = AppleCredentialMonitor.LoginContextStore(storage: storage)
        restored.reconcile(accessToken: token)
        let monitor = AppleCredentialMonitor { _ in .revoked }
        monitor.update(user: linkedAccount(), sessionID: sessionID,
                       loginProvider: restored.provider(accessToken: token))
        let revocation = await monitor.verifiedRevocation()
        XCTAssertNotNil(revocation)
    }

    func testFailedDeletionRetriesWithoutRestoringOldProvider() throws {
        let storage = FailingStorage()
        let token = try accessToken(sessionID: sessionID)
        let store = AppleCredentialMonitor.LoginContextStore(storage: storage)
        store.record(accessToken: token, provider: "apple")
        storage.failRemovals = true
        store.clear()
        XCTAssertNil(store.provider(accessToken: token))
        XCTAssertNotNil(storage.data)

        storage.failRemovals = false
        store.reconcile(accessToken: nil)
        XCTAssertNil(storage.data)
        XCTAssertNil(AppleCredentialMonitor.LoginContextStore(storage: storage).provider(accessToken: token))
    }

    func testReplacementSessionDiscardsPendingWrite() throws {
        let storage = FailingStorage()
        let token = try accessToken(sessionID: sessionID)
        let replacement = try accessToken(sessionID: UUID())
        let store = AppleCredentialMonitor.LoginContextStore(storage: storage)
        storage.failWrites = true
        store.record(accessToken: token, provider: "apple")
        storage.failWrites = false
        store.reconcile(accessToken: replacement)
        XCTAssertNil(storage.data)
        XCTAssertNil(store.provider(accessToken: token))
    }

    func testRelaunchAfterAppleLoginOnLinkedAccountChecksCredential() async throws {
        let key = "test-login-context-\(UUID())"
        defer { try? DeviceOnlyAuthStorage().remove(key: key) }
        let token = try accessToken(sessionID: sessionID)
        AppleCredentialMonitor.LoginContextStore(key: key).record(accessToken: token, provider: "apple")
        let revoked = await restoredRevocation(key: key, token: token, account: linkedAccount())
        XCTAssertTrue(revoked)
    }

    func testRelaunchAfterGoogleLoginOnLinkedAccountSkipsAppleCheck() async throws {
        let key = "test-login-context-\(UUID())"
        defer { try? DeviceOnlyAuthStorage().remove(key: key) }
        let token = try accessToken(sessionID: sessionID)
        AppleCredentialMonitor.LoginContextStore(key: key).record(accessToken: token, provider: "google")
        let restored = AppleCredentialMonitor.LoginContextStore(key: key)
        restored.reconcile(accessToken: token)
        XCTAssertEqual(restored.provider(accessToken: token), "google")
        let revoked = await restoredRevocation(key: key, token: token, account: linkedAccount())
        XCTAssertFalse(revoked)
    }

    func testRelaunchWithMismatchedSessionUUIDClearsSavedProvider() async throws {
        let key = "test-login-context-\(UUID())"
        defer { try? DeviceOnlyAuthStorage().remove(key: key) }
        let original = try accessToken(sessionID: sessionID)
        let replacement = try accessToken(sessionID: UUID())
        AppleCredentialMonitor.LoginContextStore(key: key).record(accessToken: original, provider: "apple")
        let account = linkedAccount()
        let revoked = await restoredRevocation(key: key, token: replacement, account: account)
        XCTAssertFalse(revoked)
        XCTAssertNil(try DeviceOnlyAuthStorage().retrieve(key: key))
        let oldRevoked = await restoredRevocation(key: key, token: original, account: account)
        XCTAssertFalse(oldRevoked)
    }

    func testSignOutClearsSavedProviderBeforeRelaunch() throws {
        let key = "test-login-context-\(UUID())"
        defer { try? DeviceOnlyAuthStorage().remove(key: key) }
        let token = try accessToken(sessionID: sessionID)
        let context = AppleCredentialMonitor.LoginContextStore(key: key)
        context.record(accessToken: token, provider: "apple")
        context.clear()
        XCTAssertNil(try DeviceOnlyAuthStorage().retrieve(key: key))
        XCTAssertNil(AppleCredentialMonitor.LoginContextStore(key: key).provider(accessToken: token))
    }

    func testOlderSessionWithoutContextPreservesAmbiguousLinkedAccountButChecksAppleOnly() async throws {
        let key = "test-login-context-\(UUID())"
        defer { try? DeviceOnlyAuthStorage().remove(key: key) }
        let token = try accessToken(sessionID: sessionID)
        let linkedRevoked = await restoredRevocation(key: key, token: token, account: linkedAccount())
        let appleOnlyRevoked = await restoredRevocation(key: key, token: token, account: user())
        XCTAssertFalse(linkedRevoked)
        XCTAssertTrue(appleOnlyRevoked)
    }

    func testDelayedRevocationCannotClearSwitchedAccountOrReturningAccount() async {
        let original = user()
        for next in [user(), user(id: original.id), user(provider: "email"), nil] as [User?] {
            var continuation: CheckedContinuation<ASAuthorizationAppleIDProvider.CredentialState, Error>?
            var started: CheckedContinuation<Void, Never>?
            let monitor = AppleCredentialMonitor { _ in
                try await withCheckedThrowingContinuation { pending in
                    continuation = pending
                    started?.resume()
                }
            }
            monitor.update(user: original, sessionID: sessionID)
            let pending = Task { await monitor.verifiedRevocation() }
            await withCheckedContinuation { signal in
                if continuation != nil { signal.resume() } else { started = signal }
            }
            monitor.update(user: next, sessionID: sessionID)
            monitor.update(user: original, sessionID: sessionID)
            continuation?.resume(returning: .revoked)
            let result = await pending.value
            XCTAssertNil(result)
        }
    }

    func testVerifiedResultIsInvalidatedBeforeCleanupIfAccountChanges() async throws {
        let monitor = AppleCredentialMonitor { _ in .revoked }
        let original = user()
        monitor.update(user: original, sessionID: sessionID)
        let result = await monitor.verifiedRevocation()
        let check = try XCTUnwrap(result)
        XCTAssertFalse(monitor.isCurrent(check, user: user(), sessionID: sessionID))
        monitor.update(user: nil, sessionID: sessionID)
        monitor.update(user: original, sessionID: sessionID)
        XCTAssertFalse(monitor.isCurrent(check, user: original, sessionID: sessionID))
    }

    func testDelayedRevocationCannotClearReplacementSessionWithIdenticalUserMetadata() async {
        for signedInAt in [nil, Date(timeIntervalSince1970: 1_700_000_000)] as [Date?] {
            var account = user()
            account.lastSignInAt = signedInAt
            var continuation: CheckedContinuation<ASAuthorizationAppleIDProvider.CredentialState, Error>?
            var started: CheckedContinuation<Void, Never>?
            let monitor = AppleCredentialMonitor { _ in
                try await withCheckedThrowingContinuation { pending in
                    continuation = pending
                    started?.resume()
                }
            }
            monitor.update(user: account, sessionID: sessionID, loginProvider: "apple")
            let pending = Task { await monitor.verifiedRevocation() }
            await withCheckedContinuation { signal in
                if continuation != nil { signal.resume() } else { started = signal }
            }
            // Only the SDK session changes: user, subject, identity and timestamp are identical.
            monitor.update(user: account, sessionID: UUID(), loginProvider: "apple")
            continuation?.resume(returning: .revoked)
            let result = await pending.value
            XCTAssertNil(result)
        }
    }

    func testVerifiedRevocationRejectsNewSDKSessionBeforePublishedUpdate() async throws {
        for signedInAt in [nil, Date(timeIntervalSince1970: 1_700_000_000)] as [Date?] {
            var account = user()
            account.lastSignInAt = signedInAt
            let monitor = AppleCredentialMonitor { _ in .notFound }
            monitor.update(user: account, sessionID: sessionID, loginProvider: "apple")
            let result = await monitor.verifiedRevocation()
            let check = try XCTUnwrap(result)
            // Cleanup checks the actual SDK session while holding the gate, even before didSet.
            XCTAssertFalse(monitor.isCurrent(check, user: account, sessionID: UUID(), loginProvider: "apple"))
            XCTAssertFalse(monitor.isCurrent(check, user: account, sessionID: nil, loginProvider: "apple"))
            XCTAssertTrue(monitor.isCurrent(check, user: account, sessionID: sessionID, loginProvider: "apple"))
        }
    }

    func testMissingSessionIDNeverQueriesAndInvalidatesExistingCheck() async throws {
        var calls = 0
        let account = user()
        let monitor = AppleCredentialMonitor { _ in calls += 1; return .revoked }
        monitor.update(user: account, sessionID: nil)
        let missing = await monitor.verifiedRevocation()
        XCTAssertNil(missing)
        XCTAssertEqual(calls, 0)
        monitor.update(user: account, sessionID: sessionID)
        let result = await monitor.verifiedRevocation()
        let check = try XCTUnwrap(result)
        monitor.update(user: account, sessionID: nil)
        monitor.update(user: account, sessionID: sessionID)
        XCTAssertFalse(monitor.isCurrent(check, user: account, sessionID: sessionID))
    }

    func testTokenRotationWithSameSessionIDKeepsCheckValid() async throws {
        let payload = try JSONSerialization.data(withJSONObject: ["session_id": sessionID.uuidString])
            .base64EncodedString().replacingOccurrences(of: "=", with: "")
            .replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
        let firstToken = "header.\(payload).first-signature"
        let rotatedToken = "header.\(payload).rotated-signature"
        XCTAssertNotEqual(firstToken, rotatedToken)
        let monitor = AppleCredentialMonitor { _ in .notFound }
        let account = user()
        monitor.update(user: account, sessionID: AppleCredentialMonitor.sessionID(accessToken: firstToken))
        let result = await monitor.verifiedRevocation()
        let check = try XCTUnwrap(result)
        monitor.update(user: account, sessionID: AppleCredentialMonitor.sessionID(accessToken: rotatedToken))
        XCTAssertTrue(monitor.isCurrent(check, user: account,
                                        sessionID: AppleCredentialMonitor.sessionID(accessToken: rotatedToken)))
    }
}
