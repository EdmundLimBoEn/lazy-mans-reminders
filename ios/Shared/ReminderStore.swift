import Foundation

actor ReminderStore {
    enum StoreError: LocalizedError {
        case invalidResponse
        case reminderUnavailable
        case mutationConflict
        case requestFailed(Int)
        case signedOut
        case atCapacity
        case emptyText
        case tooLong

        var errorDescription: String? {
            switch self {
            case .invalidResponse:
                return "The reminders service returned an invalid response."
            case .reminderUnavailable:
                return "This reminder is no longer available. Refresh your board and try again."
            case .mutationConflict:
                return "The reminder change could not be confirmed. Refresh your board and try again."
            case .requestFailed(let statusCode):
                return "The reminders service returned HTTP \(statusCode)."
            case .signedOut:
                return "Sign in to Notepad on this iPhone first."
            case .atCapacity:
                return ReminderBoardLimits.postItHint
            case .emptyText:
                return "Reminder text is empty."
            case .tooLong:
                return "Keep each reminder to 500 characters."
            }
        }
    }

    static let shared = ReminderStore()
#if os(macOS)
    private let clientSource = "mac"
#else
    private let clientSource = "ios"
#endif

    private let credentials: SessionCredentialStorage
    private let injectedDefaults: UserDefaults?
    private let serviceURL: URL?
    private let anonKey: String?
    private var pendingUpdates: [UUID: UUID] = [:]
    private var pendingCreates = 0
    private var isReordering = false
    private var contentRevision = 0
    private var refreshSequence = 0
    private var acceptedRefreshSequence = 0
    private var inFlightRefresh: Task<SharedSession?, Never>?
    private struct MaintenanceAttempt {
        let id = UUID()
        let userID: UUID?
        let identityRevision: String?
        var finishedAt: ContinuousClock.Instant?
    }
    private var maintenanceAttempt: MaintenanceAttempt?
    private let requestData: (URLRequest) async throws -> (Data, URLResponse)

    init(
        defaults: UserDefaults? = nil,
        credentials: SessionCredentialStorage = KeychainSessionStorage(),
        serviceURL: URL? = nil,
        anonKey: String? = nil,
        requestData: @escaping (URLRequest) async throws -> (Data, URLResponse) = {
            try await URLSession.shared.data(for: $0)
        }
    ) {
        self.credentials = credentials
        self.injectedDefaults = defaults
        self.serviceURL = serviceURL
        self.anonKey = anonKey
        self.requestData = requestData
    }

    private var supabaseURL: URL { serviceURL ?? AppConfig.supabaseURL }
    private var supabaseAnonKey: String { anonKey ?? AppConfig.supabaseAnonKey }

    private let cacheKey = "cached-reminders"
    private let cacheRevisionKey = "cached-reminders-revision"
    private let widgetSnapshotKey = "widget-reminders-snapshot"

    private struct WidgetSnapshot: Codable {
        let reminders: [Reminder]
        let userID: UUID
        let identityRevision: String?
        let cacheRevision: String?
    }
    private var sessionStorage: SharedSessionStorage {
        SharedSessionStorage(defaults: defaults, credentials: credentials)
    }
    private let identityRevisionKey = "shared-session-identity-revision"

    private func storedSession() -> SharedSession? {
        guard let data = try? sessionStorage.read(),
              let session = try? JSONDecoder().decode(SharedSession.self, from: data) else { return nil }
        return session.resolvingUserID()
    }

    func containsSession(accessToken: String, refreshToken: String) -> Bool {
        guard let stored = storedSession() else { return false }
        return stored.accessToken == accessToken && stored.refreshToken == refreshToken
    }

    func freshSession(for userID: UUID) -> SharedSession? {
        guard let session = storedSession(), session.userID == userID, session.isFresh() else {
            return nil
        }
        return session
    }

    private var defaults: UserDefaults {
        if let injectedDefaults { return injectedDefaults }
        guard let defaults = UserDefaults(suiteName: AppConfig.appGroupID) else {
            fatalError("App Group \(AppConfig.appGroupID) is not configured")
        }
        return defaults
    }

    func saveSession(
        accessToken: String,
        refreshToken: String,
        expiresAt: Date,
        userID: UUID? = nil
    ) throws {
        let session = SharedSession(
            accessToken: accessToken,
            expiresAt: expiresAt,
            refreshToken: refreshToken,
            userID: userID ?? JWTUserID.uuid(fromAccessToken: accessToken)
        )
        if let userID = session.userID, freshSession(for: userID) != nil, !session.isFresh() {
            return
        }
        let previous = storedSession()
        if previous?.userID != session.userID {
            defaults.removeObject(forKey: cacheKey)
        }
        if previous == nil || previous?.userID != session.userID
            || authSessionID(previous?.accessToken) != authSessionID(session.accessToken) {
            defaults.removeObject(forKey: widgetSnapshotKey)
            defaults.set(UUID().uuidString, forKey: identityRevisionKey)
        }
        try persist(session)
    }

    /// Identity comparison during authentication must not refresh credentials or fetch.
    func storedUserID() -> UUID? {
        storedSession()?.userID ?? cached().first?.userID
    }

    func currentUserID() async -> UUID? {
        if let session = await loadFreshSession(), let userID = session.userID {
            return userID
        }
        return cached().first?.userID
    }

    func isSignedIn() async -> Bool {
        await loadFreshSession() != nil
    }

    func clearUserData() {
        defaults.set(UUID().uuidString, forKey: identityRevisionKey)
        sessionStorage.clear()
        defaults.removeObject(forKey: widgetSnapshotKey)
        defaults.removeObject(forKey: cacheKey)
    }

    func cached() -> [Reminder] {
        cachedSnapshot() ?? []
    }

    private func cachedSnapshot() -> [Reminder]? {
        guard let data = defaults.data(forKey: cacheKey) else { return nil }
        return try? ReminderJSON.decoder.decode([Reminder].self, from: data)
    }

    /// The app owns its cache. A widget snapshot is usable only until that cache
    /// changes, including a mutation acknowledged while the widget fetch was in flight.
    func widgetCached() -> [Reminder]? {
        guard let session = storedSession(),
              let data = defaults.data(forKey: widgetSnapshotKey),
              let snapshot = try? ReminderJSON.decoder.decode(WidgetSnapshot.self, from: data),
              snapshot.userID == session.userID,
              snapshot.identityRevision == defaults.string(forKey: identityRevisionKey),
              snapshot.cacheRevision == defaults.string(forKey: cacheRevisionKey) else {
            return cachedSnapshot()
        }
        return snapshot.reminders
    }

    private func cache(_ reminders: [Reminder]) throws {
        let data = try ReminderJSON.encoder.encode(reminders)
        // Invalidate widget snapshots before publishing a newer app-owned board.
        defaults.set(UUID().uuidString, forKey: cacheRevisionKey)
        defaults.set(data, forKey: cacheKey)
    }

    /// Fallback helper. `??` uses a sync autoclosure, so `?? await cached()` does not compile.
    func refreshOrCached(refreshAuthentication: Bool = true, updateCache: Bool = true) async -> [Reminder] {
        await refreshOrCachedSnapshot(
            refreshAuthentication: refreshAuthentication, updateCache: updateCache
        ) ?? []
    }

    /// Nil means loading failed without a decodable cache; an empty snapshot is a loaded board.
    func refreshOrCachedSnapshot(refreshAuthentication: Bool = true, updateCache: Bool = true) async -> [Reminder]? {
        do {
            return try await refresh(
                performMaintenance: false,
                refreshAuthentication: refreshAuthentication,
                updateCache: updateCache
            )
        } catch {
            return updateCache ? cachedSnapshot() : widgetCached()
        }
    }

    func refresh(
        performMaintenance: Bool = true,
        refreshAuthentication: Bool = true,
        updateCache: Bool = true
    ) async throws -> [Reminder] {
        if isReordering { return cached() }
        let cacheRevision = defaults.string(forKey: cacheRevisionKey)
        let revision = contentRevision
        refreshSequence += 1
        let sequence = refreshSequence
        let identityRevision = defaults.string(forKey: identityRevisionKey)
        // Extensions use a valid shared JWT but never rotate the host SDK's refresh token.
        let candidate = refreshAuthentication ? await loadFreshSession() : storedSession()
        try Task.checkCancellation()
        guard let session = candidate, session.expiresAt > Date() else {
            throw StoreError.signedOut
        }

        try requireCurrentIdentity(session, revision: identityRevision)

        if performMaintenance {
            scheduleMaintenance(session, revision: identityRevision)
        }

        var components = URLComponents(
            url: supabaseURL.appending(path: "rest/v1/reminders"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [
            URLQueryItem(name: "select", value: "*"),
            URLQueryItem(name: "is_done", value: "eq.false"),
            URLQueryItem(name: "order", value: "sort_order.asc,created_at.asc")
        ]
        var request = URLRequest(url: components.url!, timeoutInterval: 15)
        request.setValue(clientSource, forHTTPHeaderField: "x-notepad-client")
        request.setValue(supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")

        let (responseData, response) = try await requestData(request)
        try Task.checkCancellation()
        guard let http = response as? HTTPURLResponse else {
            throw StoreError.invalidResponse
        }
        guard 200..<300 ~= http.statusCode else {
            throw StoreError.requestFailed(http.statusCode)
        }

        let reminders = try ReminderJSON.decoder.decode([Reminder].self, from: responseData)
        try requireCurrentIdentity(session, revision: identityRevision)
        // Only an acknowledged mutation or a newer accepted refresh makes this snapshot obsolete.
        if revision != contentRevision || sequence < acceptedRefreshSequence || isReordering { return cached() }
        // Widget fetches cannot use process-local revisions to guard the app's cache.
        if updateCache {
            try cache(reminders)
        } else if let userID = session.userID {
            let snapshot = WidgetSnapshot(
                reminders: reminders, userID: userID,
                identityRevision: identityRevision, cacheRevision: cacheRevision
            )
            defaults.set(try ReminderJSON.encoder.encode(snapshot), forKey: widgetSnapshotKey)
        }
        acceptedRefreshSequence = sequence
        return reminders
    }

    /// Explicit saved Shortcut targets can include completed rows, unlike the board.
    /// Lookup results must never be written into the active-board cache.
    func resolve(identifiers: [UUID]) async throws -> [Reminder] {
        var reminders = cached()
        let missing = identifiers.filter { id in !reminders.contains { $0.id == id } }
        if !missing.isEmpty {
            let identityRevision = defaults.string(forKey: identityRevisionKey)
            guard let session = await loadFreshSession(), let ownerID = session.userID else {
                throw StoreError.signedOut
            }
            try requireCurrentIdentity(session, revision: identityRevision)
            var components = URLComponents(
                url: supabaseURL.appending(path: "rest/v1/reminders"),
                resolvingAgainstBaseURL: false
            )!
            components.queryItems = [
                URLQueryItem(name: "select", value: "*"),
                URLQueryItem(name: "user_id", value: "eq.\(ownerID.uuidString)"),
                URLQueryItem(name: "id", value: "in.(\(missing.map(\.uuidString).joined(separator: ",")))")
            ]
            var request = URLRequest(url: components.url!, timeoutInterval: 15)
            request.setValue(clientSource, forHTTPHeaderField: "x-notepad-client")
            request.setValue(supabaseAnonKey, forHTTPHeaderField: "apikey")
            request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
            let (data, response) = try await requestData(request)
            try Task.checkCancellation()
            try requireCurrentIdentity(session, revision: identityRevision)
            guard let http = response as? HTTPURLResponse else { throw StoreError.invalidResponse }
            guard 200..<300 ~= http.statusCode else { throw StoreError.requestFailed(http.statusCode) }
            let resolved = try ReminderJSON.decoder.decode([Reminder].self, from: data)
            reminders.append(contentsOf: resolved.filter { $0.userID == ownerID && missing.contains($0.id) })
        }
        return identifiers.compactMap { id in reminders.first { $0.id == id } }
    }

    func reorder(ids: [UUID]) async throws -> [Reminder] {
        guard !isReordering, pendingUpdates.isEmpty, pendingCreates == 0 else { throw StoreError.mutationConflict }
        let original = cached()
        guard ids.count == original.count, Set(ids).count == ids.count,
              Set(ids) == Set(original.map(\.id)), original.allSatisfy({ !$0.isDone }) else {
            throw StoreError.mutationConflict
        }
        if ids == original.map(\.id) { return original }
        isReordering = true
        contentRevision += 1
        defer {
            isReordering = false
            contentRevision += 1
        }
        let identityRevision = defaults.string(forKey: identityRevisionKey)
        guard let session = await loadFreshSession(), let ownerID = session.userID else {
            throw StoreError.signedOut
        }
        try requireCurrentIdentity(session, revision: identityRevision)
        guard original.allSatisfy({ $0.userID == ownerID }) else { throw StoreError.mutationConflict }

        struct ReorderBody: Encodable {
            let p_ids: [UUID]
        }
        var request = URLRequest(url: supabaseURL.appending(path: "rest/v1/rpc/reorder_reminders"), timeoutInterval: 15)
        request.httpMethod = "POST"
        request.setValue(clientSource, forHTTPHeaderField: "x-notepad-client")
        request.setValue(supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try ReminderJSON.encoder.encode(ReorderBody(p_ids: ids))
        let (data, response) = try await requestData(request)
        guard let http = response as? HTTPURLResponse else { throw StoreError.invalidResponse }
        guard 200..<300 ~= http.statusCode else { throw StoreError.requestFailed(http.statusCode) }
        try requireCurrentIdentity(session, revision: identityRevision)
        guard let reordered = try? ReminderJSON.decoder.decode([Reminder].self, from: data) else {
            throw StoreError.invalidResponse
        }
        guard reordered.map(\.id) == ids,
              reordered.enumerated().allSatisfy({ index, reminder in
                  reminder.userID == ownerID && !reminder.isDone && reminder.sortOrder == index
              }) else { throw StoreError.mutationConflict }
        try cache(reordered)
        return reordered
    }

    /// Other app stores share token refresh and identity protection, without using the board cache.
    struct RequestSession {
        let session: SharedSession
        let identityRevision: String?
    }

    func requestSession(for userID: UUID) async throws -> RequestSession {
        let revision = defaults.string(forKey: identityRevisionKey)
        guard let session = await loadFreshSession(), session.userID == userID else {
            throw StoreError.signedOut
        }
        try requireCurrentIdentity(session, revision: revision)
        return RequestSession(session: session, identityRevision: revision)
    }

    func validateRequestSession(_ snapshot: RequestSession) throws {
        try requireCurrentIdentity(snapshot.session, revision: snapshot.identityRevision)
    }

    // Actor methods can resume after sign-out while an HTTP request is suspended.
    private func requireCurrentIdentity(_ session: SharedSession, revision: String?) throws {
        guard defaults.string(forKey: identityRevisionKey) == revision,
              let current = storedSession(),
              current.userID == session.userID,
              authSessionID(current.accessToken) == authSessionID(session.accessToken)
        else { throw StoreError.signedOut }
    }

    // Unverified JWT metadata is used only for local cache identity, never authorization.
    // Supabase keeps session_id stable across token rotation; legacy tokens may omit it.
    private func authSessionID(_ token: String?) -> UUID? {
        guard let token else { return nil }
        let segments = token.split(separator: ".", omittingEmptySubsequences: false)
        guard segments.count == 3,
              let data = JWTUserID.decodeBase64URL(String(segments[1])),
              let claims = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let value = claims["session_id"] as? String else { return nil }
        return UUID(uuidString: value)
    }

    private func scheduleMaintenance(_ session: SharedSession, revision: String?) {
        if let attempt = maintenanceAttempt,
           attempt.userID == session.userID, attempt.identityRevision == revision {
            // The database already runs retention hourly; throttle even failed attempts.
            guard let finishedAt = attempt.finishedAt,
                  finishedAt.duration(to: .now) >= .seconds(3600) else { return }
        }
        let attempt = MaintenanceAttempt(userID: session.userID, identityRevision: revision)
        maintenanceAttempt = attempt
        Task {
            if (try? requireCurrentIdentity(session, revision: revision)) != nil {
                await deleteOldCompletedReminders(accessToken: session.accessToken)
            }
            // A previous account's completion must not clear a newer account's attempt.
            if maintenanceAttempt?.id == attempt.id {
                maintenanceAttempt?.finishedAt = .now
            }
        }
    }

    /// Invokes `delete_old_completed_reminders` RPC. Failures are ignored so refresh still works.
    private func deleteOldCompletedReminders(accessToken: String) async {
        var request = URLRequest(
            url: supabaseURL.appending(path: "rest/v1/rpc/delete_old_completed_reminders"), timeoutInterval: 15
        )
        request.httpMethod = "POST"
        request.setValue(clientSource, forHTTPHeaderField: "x-notepad-client")
        request.setValue(supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = Data("{}".utf8)
        _ = try? await requestData(request)
    }

    /// Loads the shared Keychain session, refreshing the JWT when it is near expiry so
    /// background push handling and the lock-screen widget stay in sync after
    /// the access token's ~1h lifetime. Widget timelines only read `cached()`.
    private func loadFreshSession() async -> SharedSession? {
        guard
            let data = try? sessionStorage.read(),
            let session = try? JSONDecoder().decode(SharedSession.self, from: data)
        else {
            return nil
        }
        let identityRevision = defaults.string(forKey: identityRevisionKey)
        let resolved = session.resolvingUserID()
        if resolved.userID != session.userID {
            do { try persist(resolved) } catch { return nil }
        }
        if resolved.isFresh() { return resolved }
        guard let refreshToken = resolved.refreshToken, !refreshToken.isEmpty else {
            return resolved.expiresAt > Date() ? resolved : nil
        }
        if let inFlightRefresh {
            return await inFlightRefresh.value
        }
        let task = Task {
            await self.completeSharedSessionRefresh(
                from: resolved, refreshToken: refreshToken, identityRevision: identityRevision
            )
        }
        inFlightRefresh = task
        let completed = await task.value
        inFlightRefresh = nil
        return completed
    }

    private func completeSharedSessionRefresh(
        from resolved: SharedSession,
        refreshToken: String,
        identityRevision: String?
    ) async -> SharedSession? {
        let refreshed = await refreshAccessToken(refreshToken, userID: resolved.userID)
        do {
            try requireCurrentIdentity(resolved, revision: identityRevision)
        } catch {
            return nil
        }
        guard let current = storedSession() else { return nil }
        // The host SDK may have rotated this same session while our request awaited HTTP.
        // Use its fresh credentials and never overwrite them with a delayed response.
        if current.refreshToken != refreshToken || current.accessToken != resolved.accessToken {
            return current.isFresh() ? current : nil
        }
        if let refreshed {
            do { try persist(refreshed) } catch { return nil }
            NotificationCenter.default.post(
                name: .didRefreshSharedSession,
                object: nil,
                userInfo: [
                    "accessToken": refreshed.accessToken,
                    "refreshToken": refreshed.refreshToken ?? refreshToken,
                ]
            )
            return refreshed
        }
        return resolved.expiresAt > Date() ? resolved : nil
    }

    private func persist(_ session: SharedSession) throws {
        try sessionStorage.write(JSONEncoder().encode(session))
    }

    private func refreshAccessToken(_ refreshToken: String, userID: UUID?) async -> SharedSession? {
        var components = URLComponents(
            url: supabaseURL.appending(path: "auth/v1/token"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [URLQueryItem(name: "grant_type", value: "refresh_token")]
        guard let url = components.url else { return nil }

        var request = URLRequest(url: url, timeoutInterval: 10)
        request.httpMethod = "POST"
        request.setValue(supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try? JSONSerialization.data(withJSONObject: ["refresh_token": refreshToken])

        guard
            let (data, response) = try? await requestData(request),
            let http = response as? HTTPURLResponse,
            200..<300 ~= http.statusCode,
            let payload = try? JSONDecoder().decode(TokenRefreshResponse.self, from: data)
        else {
            return nil
        }
        return payload.makeSession(fallbackRefreshToken: refreshToken, userID: userID)
    }

    /// Creates a reminder via POST, updates the App Group cache, and returns the active reminders.
    func create(text: String, userID: UUID? = nil) async throws -> [Reminder] {
        try await createAcknowledged(text: text, userID: userID).board
    }

    /// Keeps the exact server acknowledgement separate from other rows on the board.
    func createAcknowledged(
        text: String, userID: UUID? = nil, id: UUID? = nil, reconcile: Bool = false
    ) async throws -> (created: Reminder, board: [Reminder]) {
        guard !isReordering else { throw StoreError.mutationConflict }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw StoreError.emptyText
        }
        guard trimmed.unicodeScalars.count <= 500 else {
            throw StoreError.tooLong
        }
        guard !reconcile || id != nil else { throw StoreError.mutationConflict }
        if !reconcile && ReminderBoardLimits.isAtCapacity(cached().filter { !$0.isDone }.count) {
            throw StoreError.atCapacity
        }
        // Exclude reorder before authentication or transport can suspend the actor.
        pendingCreates += 1
        defer { pendingCreates -= 1 }
        let identityRevision = defaults.string(forKey: identityRevisionKey)
        guard let session = await loadFreshSession() else {
            throw StoreError.signedOut
        }
        try requireCurrentIdentity(session, revision: identityRevision)
        guard let ownerID = session.userID,
              userID == nil || userID == ownerID else {
            throw StoreError.signedOut
        }
        if reconcile, let id {
            var components = URLComponents(
                url: supabaseURL.appending(path: "rest/v1/reminders"), resolvingAgainstBaseURL: false
            )!
            components.queryItems = [
                URLQueryItem(name: "select", value: "*"),
                URLQueryItem(name: "user_id", value: "eq.\(ownerID.uuidString)"),
                URLQueryItem(name: "id", value: "eq.\(id.uuidString)")
            ]
            var lookup = URLRequest(url: components.url!, timeoutInterval: 15)
            lookup.setValue("ios", forHTTPHeaderField: "x-notepad-client")
            lookup.setValue(supabaseAnonKey, forHTTPHeaderField: "apikey")
            lookup.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
            let (data, response) = try await requestData(lookup)
            try requireCurrentIdentity(session, revision: identityRevision)
            guard let http = response as? HTTPURLResponse else { throw StoreError.invalidResponse }
            guard 200..<300 ~= http.statusCode else { throw StoreError.requestFailed(http.statusCode) }
            guard let rows = try? ReminderJSON.decoder.decode([Reminder].self, from: data) else {
                throw StoreError.invalidResponse
            }
            if !rows.isEmpty {
                let created = try acknowledgedReminder(data, ownerID: ownerID, id: id)
                return (created: created, board: try cacheAcknowledgedReminder(created))
            }
            if ReminderBoardLimits.isAtCapacity(cached().filter { !$0.isDone }.count) {
                throw StoreError.atCapacity
            }
        }
        struct CreateBody: Encodable {
            let id: UUID?
            let text: String
            let userID: UUID

            enum CodingKeys: String, CodingKey {
                case id, text
                case userID = "user_id"
                case sortOrder = "sort_order"
            }

            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encodeIfPresent(id, forKey: .id)
                try container.encode(text, forKey: .text)
                try container.encode(userID, forKey: .userID)
                try container.encodeNil(forKey: .sortOrder)
            }
        }
        var request = URLRequest(url: supabaseURL.appending(path: "rest/v1/reminders"))
        request.httpMethod = "POST"
        request.setValue(clientSource, forHTTPHeaderField: "x-notepad-client")
        request.setValue(supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("return=representation", forHTTPHeaderField: "Prefer")
        request.httpBody = try ReminderJSON.encoder.encode(
            CreateBody(id: id, text: trimmed, userID: ownerID)
        )
        let (responseData, response) = try await requestData(request)
        guard let http = response as? HTTPURLResponse else {
            throw StoreError.invalidResponse
        }
        guard 200..<300 ~= http.statusCode else {
            if ReminderBoardLimits.isCapacityRejection(responseData) {
                throw StoreError.atCapacity
            }
            throw StoreError.requestFailed(http.statusCode)
        }

        try requireCurrentIdentity(session, revision: identityRevision)
        let created = try acknowledgedReminder(responseData, ownerID: ownerID, id: id, text: trimmed, isDone: false)
        return (created: created, board: try cacheAcknowledgedReminder(created))
    }

    private func acknowledgedReminder(
        _ data: Data, ownerID: UUID, id: UUID? = nil, text: String? = nil, isDone: Bool? = nil
    ) throws -> Reminder {
        guard let rows = try? ReminderJSON.decoder.decode([Reminder].self, from: data) else {
            throw StoreError.invalidResponse
        }
        guard !rows.isEmpty else { throw StoreError.reminderUnavailable }
        guard rows.count == 1, let reminder = rows.first,
              reminder.userID == ownerID,
              id == nil || reminder.id == id,
              text == nil || reminder.text == text,
              isDone == nil || reminder.isDone == isDone else {
            throw StoreError.mutationConflict
        }
        return reminder
    }

    private func cacheAcknowledgedReminder(_ reminder: Reminder) throws -> [Reminder] {
        contentRevision += 1
        var reminders = cached().filter { $0.id != reminder.id && !$0.isDone }
        if !reminder.isDone { reminders.append(reminder) }
        reminders.sort {
            if $0.sortOrder != $1.sortOrder { return $0.sortOrder < $1.sortOrder }
            return $0.createdAt < $1.createdAt
        }
        try cache(reminders)
        return reminders
    }

    /// Marks a reminder done via PATCH, updates the App Group cache, and returns the remaining active reminders.
    func markDone(id: UUID) async throws -> [Reminder] {
        try await update(id: id, isDone: true)
    }

    /// Patches text and/or completion. Returns the active (not done) cache afterwards.
    func update(id: UUID, text: String? = nil, isDone: Bool? = nil) async throws -> [Reminder] {
        guard !isReordering else { throw StoreError.mutationConflict }
        guard text != nil || isDone != nil else { return cached() }
        return try await updateAcknowledged(id: id, text: text, isDone: isDone).activeReminders
    }

    /// Returns the acknowledged row even when completion removes it from the active cache.
    func updateAcknowledged(
        id: UUID, text: String? = nil, isDone: Bool? = nil
    ) async throws -> (reminder: Reminder, activeReminders: [Reminder]) {
        guard !isReordering else { throw StoreError.mutationConflict }
        let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let trimmed {
            guard !trimmed.isEmpty else { throw StoreError.emptyText }
            guard trimmed.unicodeScalars.count <= 500 else { throw StoreError.tooLong }
        }
        guard trimmed != nil || isDone != nil else { throw StoreError.mutationConflict }
        // Reserve this reminder before authentication or transport can suspend the actor.
        guard pendingUpdates[id] == nil else { throw StoreError.mutationConflict }
        let mutationID = UUID()
        pendingUpdates[id] = mutationID
        defer {
            if pendingUpdates[id] == mutationID { pendingUpdates.removeValue(forKey: id) }
        }
        let identityRevision = defaults.string(forKey: identityRevisionKey)
        guard let session = await loadFreshSession(), let ownerID = session.userID else {
            throw StoreError.signedOut
        }
        try requireCurrentIdentity(session, revision: identityRevision)
        guard pendingUpdates[id] == mutationID else { throw StoreError.mutationConflict }

        struct UpdateBody: Encodable {
            var text: String?
            var isDone: Bool?

            enum CodingKeys: String, CodingKey {
                case text
                case isDone = "is_done"
            }

            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                if let text { try container.encode(text, forKey: .text) }
                if let isDone { try container.encode(isDone, forKey: .isDone) }
            }
        }

        var components = URLComponents(
            url: supabaseURL.appending(path: "rest/v1/reminders"),
            resolvingAgainstBaseURL: false
        )!
        components.queryItems = [
            URLQueryItem(name: "id", value: "eq.\(id.uuidString)")
        ]
        var request = URLRequest(url: components.url!, timeoutInterval: 15)
        request.httpMethod = "PATCH"
        request.setValue(clientSource, forHTTPHeaderField: "x-notepad-client")
        request.setValue(supabaseAnonKey, forHTTPHeaderField: "apikey")
        request.setValue("Bearer \(session.accessToken)", forHTTPHeaderField: "Authorization")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("return=representation", forHTTPHeaderField: "Prefer")
        request.httpBody = try ReminderJSON.encoder.encode(
            UpdateBody(text: trimmed, isDone: isDone)
        )

        if isDone == false {
            struct ReopenBody: Encodable {
                let p_user_id: UUID
                let p_reminder_id: UUID
                let p_text: String?
            }
            request.url = supabaseURL.appending(path: "rest/v1/rpc/reopen_reminder")
            request.httpMethod = "POST"
            request.httpBody = try ReminderJSON.encoder.encode(
                ReopenBody(p_user_id: ownerID, p_reminder_id: id, p_text: trimmed)
            )
        }

        let (responseData, response) = try await requestData(request)
        guard let http = response as? HTTPURLResponse else {
            throw StoreError.invalidResponse
        }
        guard 200..<300 ~= http.statusCode else {
            if ReminderBoardLimits.isCapacityRejection(responseData) {
                throw StoreError.atCapacity
            }
            throw StoreError.requestFailed(http.statusCode)
        }

        try requireCurrentIdentity(session, revision: identityRevision)
        // A returned row is a snapshot; a newer same-ID request makes it obsolete.
        guard pendingUpdates[id] == mutationID else { throw StoreError.mutationConflict }
        let updated = try acknowledgedReminder(responseData, ownerID: ownerID, id: id, text: trimmed, isDone: isDone)
        return (updated, try cacheAcknowledgedReminder(updated))
    }
}
