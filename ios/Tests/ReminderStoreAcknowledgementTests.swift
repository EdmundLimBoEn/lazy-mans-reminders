import Foundation
import XCTest
@testable import LazyMansReminders

final class ReminderStoreAcknowledgementTests: XCTestCase {
    func testComposerRetriesLostAcknowledgementWithoutAnotherInsert() async throws {
        let ownerID = UUID()
        let suiteName = "ComposerRetry.\(UUID())"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let transport = ComposerTransport()
        let store = ReminderStore(
            defaults: defaults, credentials: MemorySessionCredentials(),
            serviceURL: URL(string: "https://reminders.invalid")!,
            anonKey: "test", requestData: { try await transport.send($0) }
        )
        try await store.saveSession(accessToken: "test-token", refreshToken: "test-refresh",
                                    expiresAt: Date().addingTimeInterval(3600), userID: ownerID)
        var draft = ReminderDraft()
        draft.edit("Buy milk")
        let first = draft.beginSubmission(ownerID: ownerID)!
        do {
            _ = try await store.createAcknowledged(text: first.text, userID: first.ownerID,
                                                   id: first.id, reconcile: first.isRetry)
            XCTFail("First acknowledgement should be lost")
        } catch {
            XCTAssertEqual((error as? URLError)?.code, .timedOut)
            draft.finishSubmission(id: first.id, succeeded: false)
        }
        let committed = await transport.rows
        XCTAssertEqual(committed.count, 1)
        // Simulate a board refresh discovering the committed row and filling the board.
        let fullBoard = committed + (0..<max(0, ReminderBoardLimits.maxActive - 1)).map { _ in
            sample(userID: ownerID)
        }
        defaults.set(try ReminderJSON.encoder.encode(fullBoard), forKey: "cached-reminders")
        let retry = draft.beginSubmission(ownerID: ownerID)!
        let acknowledged = try await store.createAcknowledged(text: retry.text, userID: retry.ownerID,
                                                               id: retry.id, reconcile: retry.isRetry)
        draft.finishSubmission(id: retry.id, succeeded: true)
        let afterRetry = await transport.rows
        XCTAssertEqual(afterRetry.count, 1)
        XCTAssertEqual(acknowledged.created.id, committed.first?.id)
        XCTAssertEqual(acknowledged.created.id, first.id)
        XCTAssertTrue(draft.text.isEmpty)
        XCTAssertFalse(draft.canSubmit)

        // Make room for an intentional new submission of the same text.
        defaults.set(try ReminderJSON.encoder.encode([Reminder]()), forKey: "cached-reminders")
        draft.edit("Buy milk")
        let second = draft.beginSubmission(ownerID: ownerID)!
        let secondResult = try await store.createAcknowledged(text: second.text, userID: second.ownerID,
                                                               id: second.id, reconcile: second.isRetry)
        draft.finishSubmission(id: second.id, succeeded: true)
        let finalRows = await transport.rows
        XCTAssertEqual(finalRows.count, 2)
        XCTAssertNotEqual(secondResult.created.id, acknowledged.created.id)
        XCTAssertEqual(finalRows.map(\.text), ["Buy milk", "Buy milk"])
        XCTAssertTrue(draft.text.isEmpty)
    }

    private actor ComposerTransport {
        var rows: [Reminder] = []

        func send(_ request: URLRequest) throws -> (Data, URLResponse) {
            let url = try XCTUnwrap(request.url)
            let returned: [Reminder]
            if request.httpMethod == "POST" {
                let body = try XCTUnwrap(request.httpBody)
                let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
                let id = (fields["id"] as? String).flatMap(UUID.init(uuidString:)) ?? UUID()
                let owner = try XCTUnwrap((fields["user_id"] as? String).flatMap(UUID.init(uuidString:)))
                let row = Reminder(id: id, userID: owner, text: try XCTUnwrap(fields["text"] as? String),
                                   sortOrder: rows.count, isDone: false, createdAt: Date())
                rows.append(row)
                if rows.count == 1 { throw URLError(.timedOut) }
                returned = [row]
            } else {
                XCTAssertEqual(request.httpMethod ?? "GET", "GET")
                let query = try XCTUnwrap(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems)
                returned = rows.filter { row in
                    query.contains(URLQueryItem(name: "id", value: "eq.\(row.id.uuidString)")) &&
                    query.contains(URLQueryItem(name: "user_id", value: "eq.\(row.userID.uuidString)"))
                }
            }
            return (try ReminderJSON.encoder.encode(returned),
                    HTTPURLResponse(url: url, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }
    }

    func testCreateAndEditAccept500UnicodeCodePoints() async throws {
        for text in [String(repeating: "😀", count: 500),
                     String(repeating: "e\u{0301}", count: 250)] {
            for creating in [true, false] {
                let original = sample()
                var returned = creating ? sample(userID: original.userID) : original
                returned.text = text
                let fixture = Fixture(data: try ReminderJSON.encoder.encode([returned]),
                                      method: creating ? "POST" : "PATCH")
                defer { fixture.cleanUp() }
                try await fixture.signInAndSeed(original)
                let input = "  \(text)  "
                let result = try await (creating
                    ? fixture.store.create(text: input)
                    : fixture.store.update(id: original.id, text: input))
                XCTAssertTrue(result.contains(returned))
            }
        }
    }

    func testCreateAndEditReject501CodePointsBeforeRequest() async throws {
        for text in [String(repeating: "😀", count: 501),
                     String(repeating: "e\u{0301}", count: 250) + "x",
                     String(repeating: "👩‍💻", count: 167)] {
            for creating in [true, false] {
                let original = sample()
                let fixture = Fixture(data: Data("[]".utf8), method: "NO REQUEST")
                defer { fixture.cleanUp() }
                try await fixture.signInAndSeed(original)
                do {
                    if creating {
                        _ = try await fixture.store.create(text: text)
                    } else {
                        _ = try await fixture.store.update(id: original.id, text: text)
                    }
                    XCTFail("More than 500 code points must be rejected")
                } catch {
                    XCTAssertEqual(error.localizedDescription, "Keep each reminder to 500 characters.")
                }
                let cache = await fixture.store.cached()
                XCTAssertEqual(cache, [original])
            }
        }
    }

    func testZeroRowsRejectCompletionEditAndReopenWithoutChangingCache() async throws {
        for mutation in Mutation.allCases {
            try await assertRejected(Data("[]".utf8), mutation: mutation,
                                     message: "This reminder is no longer available. Refresh your board and try again.")
        }
    }

    func testWrongIDOwnerAndMultipleRowsRejectWithoutChangingCache() async throws {
        let original = sample()
        let wrongID = sample(userID: original.userID)
        let wrongOwner = sample(id: original.id)
        for rows in [[wrongID], [wrongOwner], [original, original]] {
            for mutation in Mutation.allCases {
                try await assertRejected(try ReminderJSON.encoder.encode(rows), original: original,
                                         mutation: mutation,
                                         message: "The reminder change could not be confirmed. Refresh your board and try again.")
            }
        }
    }

    func testMalformedOrIncompleteRepresentationRejectsWithoutChangingCache() async throws {
        let original = sample()
        let valid = try ReminderJSON.encoder.encode([original])
        var rows = try XCTUnwrap(JSONSerialization.jsonObject(with: valid) as? [[String: Any]])
        rows[0].removeValue(forKey: "is_done")
        let missingField = try JSONSerialization.data(withJSONObject: rows)
        rows[0]["is_done"] = "false"
        let wrongType = try JSONSerialization.data(withJSONObject: rows)
        rows[0]["is_done"] = false
        rows[0]["created_at"] = "not-a-date"
        let badDate = try JSONSerialization.data(withJSONObject: rows)
        for data in [Data(), Data("not json".utf8), Data("{}".utf8), missingField, wrongType, badDate] {
            try await assertRejected(data, original: original, mutation: .edit,
                                     message: "The reminders service returned an invalid response.")
        }
    }

    func testHTTPFailureKeepsCache() async throws {
        try await assertRejected(Data("[]".utf8), mutation: .complete, status: 403,
                                 message: "The reminders service returned HTTP 403.")
    }

    func testTransportFailureKeepsCache() async throws {
        let original = sample()
        let fixture = Fixture(data: Data(), transportFailure: true)
        defer { fixture.cleanUp() }
        try await fixture.signInAndSeed(original)
        do {
            _ = try await fixture.store.markDone(id: original.id)
            XCTFail("Transport failure must throw")
        } catch {
            XCTAssertEqual((error as? URLError)?.code, .timedOut)
        }
        let cache = await fixture.store.cached()
        XCTAssertEqual(cache, [original])
    }

    func testCompletionEditAndReopenApplyReturnedRowWithoutFollowupFetch() async throws {
        for mutation in Mutation.allCases {
            var original = sample()
            original.isDone = mutation == .reopen
            var returned = original
            returned.text = mutation == .edit ? "Client text" : "Server text"
            returned.sortOrder = -1
            returned.isDone = mutation == .complete
            let fixture = Fixture(data: try ReminderJSON.encoder.encode([returned]),
                                  method: mutation == .reopen ? "POST" : "PATCH")
            defer { fixture.cleanUp() }
            try await fixture.signInAndSeed(original)
            let result = try await mutation.perform(fixture.store, id: original.id)
            XCTAssertEqual(result, returned.isDone ? [] : [returned])
            let cache = await fixture.store.cached()
            XCTAssertEqual(cache, result)
        }
    }

    func testReopenUsesOwnerLockedRPCWithOptionalText() async throws {
        for text in [nil, "Edited"] as [String?] {
            var returned = sample()
            returned.text = text ?? returned.text
            let expected = returned
            let suite = "ReopenRPC.\(UUID().uuidString)"
            let defaults = UserDefaults(suiteName: suite)!
            defer { defaults.removePersistentDomain(forName: suite) }
            let store = ReminderStore(
                defaults: defaults, credentials: MemorySessionCredentials(), serviceURL: URL(string: "https://reminders.invalid")!,
                anonKey: "test-anon-key", requestData: { request in
                    XCTAssertEqual(request.httpMethod, "POST")
                    XCTAssertEqual(request.url?.path, "/rest/v1/rpc/reopen_reminder")
                    XCTAssertNil(request.url?.query)
                    let body = try JSONSerialization.jsonObject(with: request.httpBody!) as! [String: String]
                    XCTAssertEqual(body["p_user_id"]?.lowercased(), expected.userID.uuidString.lowercased())
                    XCTAssertEqual(body["p_reminder_id"]?.lowercased(), expected.id.uuidString.lowercased())
                    XCTAssertEqual(body["p_text"], text)
                    return (try ReminderJSON.encoder.encode([expected]),
                            HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
                })
            try await store.saveSession(accessToken: "test-token", refreshToken: "test-refresh",
                                        expiresAt: Date().addingTimeInterval(3600), userID: returned.userID)
            let result = try await store.update(id: returned.id, text: text, isDone: false)
            XCTAssertEqual(result, [returned])
        }
    }

    func testIgnoredRequestedFieldsRejectCompletionEditReopenAndCombinedUpdate() async throws {
        let original = sample()
        let conflict = "The reminder change could not be confirmed. Refresh your board and try again."
        try await assertRejected(try ReminderJSON.encoder.encode([original]), original: original,
                                 mutation: .complete, message: conflict)
        try await assertRejected(try ReminderJSON.encoder.encode([original]), original: original,
                                 mutation: .edit, message: conflict)
        var completed = original
        completed.isDone = true
        try await assertRejected(try ReminderJSON.encoder.encode([completed]), original: completed,
                                 mutation: .reopen, message: conflict)
        for matchesText in [false, true] {
            var returned = original
            returned.text = matchesText ? "Client text" : original.text
            returned.isDone = !matchesText
            let fixture = Fixture(data: try ReminderJSON.encoder.encode([returned]))
            defer { fixture.cleanUp() }
            try await fixture.signInAndSeed(original)
            do {
                _ = try await fixture.store.update(id: original.id, text: "Client text", isDone: true)
                XCTFail("Both requested fields must match")
            } catch {
                XCTAssertEqual(error.localizedDescription, conflict)
            }
            let cache = await fixture.store.cached()
            XCTAssertEqual(cache, [original])
        }
    }

    func testCreateRequiresOneValidOwnedRowAndUsesServerValues() async throws {
        let original = sample()
        var created = sample(userID: original.userID)
        created.text = "New reminder"
        created.sortOrder = -1
        let wrongOwner = sample()
        var wrongText = created
        wrongText.text = "Ignored request"
        var wrongCompletion = created
        wrongCompletion.isDone = true
        for rows in [[], [wrongOwner], [created, created], [wrongText], [wrongCompletion]] {
            let fixture = Fixture(data: try ReminderJSON.encoder.encode(rows), method: "POST")
            defer { fixture.cleanUp() }
            try await fixture.signInAndSeed(original)
            do {
                _ = try await fixture.store.create(text: "New reminder")
                XCTFail("Unacknowledged create must throw")
            } catch {
                XCTAssertFalse(error.localizedDescription.isEmpty)
            }
            let cache = await fixture.store.cached()
            XCTAssertEqual(cache, [original])
        }
        let fixture = Fixture(data: try ReminderJSON.encoder.encode([created]), method: "POST")
        defer { fixture.cleanUp() }
        try await fixture.signInAndSeed(original)
        let result = try await fixture.store.create(text: "New reminder")
        XCTAssertEqual(result, [created, original])
        let cache = await fixture.store.cached()
        XCTAssertEqual(cache, result)
    }

    func testCreateIntentReturnsItsAcknowledgedRowWhenDuplicateCreationFinishesFirst() async throws {
        let suiteName = "ReminderCreateIntentTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        var first = sample()
        first.text = "Same title"
        var second = sample(userID: first.userID)
        second.text = first.text
        second.sortOrder = first.sortOrder + 1
        let started = XCTestExpectation(description: "First creation committed; response held")
        let network = DuplicateCreateNetwork(first: first, second: second, started: started)
        let store = ReminderStore(
            defaults: defaults, credentials: MemorySessionCredentials(),
            serviceURL: URL(string: "https://reminders.invalid")!, anonKey: "test-anon-key",
            requestData: { try await network.send($0) }
        )
        try await store.saveSession(accessToken: "test-token", refreshToken: "test-refresh",
                                    expiresAt: Date().addingTimeInterval(3600), userID: first.userID)

        let firstTask = Task {
            try await ReminderIntentActions.create(title: "  Same title  ", store: store,
                                                   publish: { await network.publish($0) })
        }
        await fulfillment(of: [started], timeout: 3)
        let secondResult: Reminder
        do {
            secondResult = try await ReminderIntentActions.create(
                title: "Same title", store: store, publish: { await network.publish($0) }
            )
        } catch {
            await network.releaseFirst()
            _ = try? await firstTask.value
            throw error
        }
        await network.releaseFirst()
        let firstResult = try await firstTask.value

        XCTAssertEqual(secondResult, second)
        XCTAssertEqual(firstResult, first, "The intent must return its own acknowledgement, not the last title match")
        let cache = await store.cached()
        let publications = await network.publications
        XCTAssertEqual(cache, [first, second])
        XCTAssertEqual(publications, [[second], [first, second]])
    }

    private actor DuplicateCreateNetwork {
        let first: Reminder
        let second: Reminder
        let started: XCTestExpectation
        private var createCount = 0
        private var continuation: CheckedContinuation<Void, Never>?
        var publications: [[Reminder]] = []

        init(first: Reminder, second: Reminder, started: XCTestExpectation) {
            self.first = first
            self.second = second
            self.started = started
        }

        func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
            let rows: [Reminder]
            if request.httpMethod == "GET" {
                rows = []
            } else {
                XCTAssertEqual(request.httpMethod, "POST")
                XCTAssertEqual(request.value(forHTTPHeaderField: "Prefer"), "return=representation")
                createCount += 1
                let created = createCount == 1 ? first : second
                if createCount == 1 {
                    await withCheckedContinuation { continuation in
                        self.continuation = continuation
                        started.fulfill()
                    }
                }
                rows = [created]
            }
            return (try ReminderJSON.encoder.encode(rows),
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }

        func publish(_ board: [Reminder]) { publications.append(board) }

        func releaseFirst() {
            continuation?.resume()
            continuation = nil
        }
    }

    func testCreateRejectsMalformedResponseWithoutChangingCache() async throws {
        let original = sample()
        for data in [Data(), Data("{}".utf8)] {
            let fixture = Fixture(data: data, method: "POST")
            defer { fixture.cleanUp() }
            try await fixture.signInAndSeed(original)
            do {
                _ = try await fixture.store.create(text: "New reminder")
                XCTFail("Malformed create must throw")
            } catch {
                XCTAssertEqual(error.localizedDescription, "The reminders service returned an invalid response.")
            }
            let cache = await fixture.store.cached()
            XCTAssertEqual(cache, [original])
        }
    }

    func testCreateCannotUseAnotherOwnerEvenWithAValidResponse() async throws {
        let original = sample()
        let fixture = Fixture(data: try ReminderJSON.encoder.encode([original]), method: "NO REQUEST")
        defer { fixture.cleanUp() }
        try await fixture.signInAndSeed(original)
        do {
            _ = try await fixture.store.create(text: "New reminder", userID: UUID())
            XCTFail("Explicit owner must match the session")
        } catch {
            XCTAssertEqual(error.localizedDescription, "Sign in to Notepad on this iPhone first.")
        }
        let cache = await fixture.store.cached()
        XCTAssertEqual(cache, [original])
    }

    func testSameIDUpdatesAreRejectedBeforeTransportAndCanRetryAfterSuccessOrFailure() async throws {
        for failsFirst in [false, true] {
            let suiteName = "ReminderStoreExclusionTests.\(UUID().uuidString)"
            let defaults = UserDefaults(suiteName: suiteName)!
            defer { defaults.removePersistentDomain(forName: suiteName) }
            let original = sample()
            let started = XCTestExpectation(description: "First write held before commit")
            let network = HeldWriteNetwork(original: original, started: started, failsFirst: failsFirst)
            // Isolate the shared Keychain and avoid requiring simulator Keychain entitlements.
            let credentials = MemorySessionCredentials()
            let store = ReminderStore(
                defaults: defaults, credentials: credentials,
                serviceURL: URL(string: "https://reminders.invalid")!,
                anonKey: "test-anon-key", requestData: { try await network.send($0) }
            )
            try await store.saveSession(accessToken: "test-token", refreshToken: "test-refresh",
                                        expiresAt: Date().addingTimeInterval(3600), userID: original.userID)
            let savedSession = try JSONDecoder().decode(SharedSession.self, from: XCTUnwrap(credentials.data))
            XCTAssertEqual(savedSession.userID, original.userID)
            defaults.set(try ReminderJSON.encoder.encode([original]), forKey: "cached-reminders")
            let first = Task { try await store.update(id: original.id, text: "First edit") }
            await fulfillment(of: [started], timeout: 3)

            for mutation in Mutation.allCases {
                do {
                    _ = try await mutation.perform(store, id: original.id)
                    XCTFail("An overlapping same-ID mutation must not reach the server")
                } catch {
                    XCTAssertEqual(error.localizedDescription,
                                   "The reminder change could not be confirmed. Refresh your board and try again.")
                }
            }
            do {
                _ = try await store.updateAcknowledged(id: original.id, text: "Shortcut title", isDone: true)
                XCTFail("An overlapping combined Shortcuts update must not reach the server")
            } catch {
                XCTAssertEqual(error.localizedDescription,
                               "The reminder change could not be confirmed. Refresh your board and try again.")
            }
            let requests = await network.requestCount
            XCTAssertEqual(requests, 1)
            let pendingCache = await store.cached()
            XCTAssertEqual(pendingCache, [original])

            await network.release()
            do {
                let result = try await first.value
                XCTAssertFalse(failsFirst)
                XCTAssertEqual(result.first?.text, "First edit")
            } catch {
                XCTAssertTrue(failsFirst)
                XCTAssertEqual((error as? URLError)?.code, .timedOut)
            }
            let result = try await store.update(id: original.id, text: "Retried edit")
            let stored = await network.stored
            let cache = await store.cached()
            XCTAssertEqual(stored.text, "Retried edit")
            XCTAssertEqual(result, [stored])
            XCTAssertEqual(cache, result)

            let completed = try await store.updateAcknowledged(
                id: original.id, text: "Shortcut title", isDone: true
            )
            let completedStored = await network.stored
            XCTAssertEqual(completed.reminder, completedStored)
            XCTAssertEqual(completed.reminder.text, "Shortcut title")
            XCTAssertTrue(completed.reminder.isDone)
            XCTAssertEqual(completed.activeReminders, [])
            let completedCache = await store.cached()
            XCTAssertEqual(completedCache, [])
        }
    }

    private actor HeldWriteNetwork {
        var stored: Reminder
        var requestCount = 0
        let started: XCTestExpectation
        let failsFirst: Bool
        private var continuation: CheckedContinuation<Void, Never>?

        init(original: Reminder, started: XCTestExpectation, failsFirst: Bool) {
            stored = original
            self.started = started
            self.failsFirst = failsFirst
        }

        func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
            requestCount += 1
            XCTAssertEqual(request.httpMethod, "PATCH")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test-token")
            let body = try XCTUnwrap(request.httpBody)
            let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            if requestCount == 1 {
                await withCheckedContinuation { continuation in
                    self.continuation = continuation
                    started.fulfill()
                }
                if failsFirst { throw URLError(.timedOut) }
            }
            // Apply the write at commit time, after any deliberate transport delay.
            if let text = fields["text"] as? String { stored.text = text }
            if let isDone = fields["is_done"] as? Bool { stored.isDone = isDone }
            return (try ReminderJSON.encoder.encode([stored]),
                    HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!)
        }

        func release() {
            continuation?.resume()
            continuation = nil
        }
    }

    func testOverlappingUpdatesForDifferentIDsBothSucceed() async throws {
        let suiteName = "ReminderStoreOverlapTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let editStarted = XCTestExpectation(description: "Edit committed; response held")
        let completionStarted = XCTestExpectation(description: "Completion committed; response held")
        let network = OverlappingNetwork(editStarted: editStarted, completionStarted: completionStarted)
        let store = ReminderStore(
            defaults: defaults, credentials: MemorySessionCredentials(), serviceURL: URL(string: "https://reminders.invalid")!,
            anonKey: "test-anon-key", requestData: { try await network.send($0) }
        )
        let original = sample()
        let toComplete = sample(userID: original.userID)
        try await store.saveSession(accessToken: "test-token", refreshToken: "test-refresh",
                                    expiresAt: Date().addingTimeInterval(3600), userID: original.userID)
        defaults.set(try ReminderJSON.encoder.encode([original, toComplete]), forKey: "cached-reminders")

        let editTask = Task { try await store.update(id: original.id, text: "Edited") }
        await fulfillment(of: [editStarted], timeout: 3)
        let completionTask = Task { try await store.markDone(id: toComplete.id) }
        await fulfillment(of: [completionStarted], timeout: 3)

        var completed = toComplete
        completed.isDone = true
        await network.finish(completion: true, data: try ReminderJSON.encoder.encode([completed]))
        let completionResult = try await completionTask.value
        XCTAssertEqual(completionResult, [original])

        var editedSnapshot = original
        editedSnapshot.text = "Edited"
        await network.finish(completion: false, data: try ReminderJSON.encoder.encode([editedSnapshot]))
        let result = try await editTask.value
        XCTAssertEqual(result, [editedSnapshot])
        let cache = await store.cached()
        XCTAssertEqual(cache, [editedSnapshot])
    }

    func testOverlapFixtureBuffersResponsesBeforeRequestsStart() async throws {
        let editStarted = XCTestExpectation(description: "Buffered edit started")
        let completionStarted = XCTestExpectation(description: "Buffered completion started")
        let network = OverlappingNetwork(editStarted: editStarted, completionStarted: completionStarted)
        for completion in [false, true] {
            let expected = Data((completion ? "completion" : "edit").utf8)
            await network.finish(completion: completion, data: expected)
            await network.finish(completion: completion, data: Data("duplicate".utf8))
            var request = URLRequest(url: URL(string: "https://reminders.invalid/rest/v1/reminders")!)
            request.httpMethod = "PATCH"
            request.setValue("return=representation", forHTTPHeaderField: "Prefer")
            let body: [String: Any] = completion ? ["is_done": true] : ["text": "Edited"]
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
            let (data, response) = try await network.send(request)
            XCTAssertEqual(data, expected, "First completion must be preserved for a late request")
            XCTAssertEqual((response as? HTTPURLResponse)?.statusCode, 200)
        }
        await fulfillment(of: [editStarted, completionStarted], timeout: 3)
    }

    private actor OverlappingNetwork {
        let editStarted: XCTestExpectation
        let completionStarted: XCTestExpectation
        private var pending: [Bool: CheckedContinuation<(Data, URLResponse), Error>] = [:]
        private var completions: [Bool: (Data, URLResponse)] = [:]

        init(editStarted: XCTestExpectation, completionStarted: XCTestExpectation) {
            self.editStarted = editStarted
            self.completionStarted = completionStarted
        }

        func send(_ request: URLRequest) async throws -> (Data, URLResponse) {
            XCTAssertEqual(request.httpMethod, "PATCH")
            XCTAssertEqual(request.value(forHTTPHeaderField: "Prefer"), "return=representation")
            let body = try XCTUnwrap(request.httpBody)
            let fields = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
            let completion = fields["is_done"] as? Bool == true
            if let result = completions[completion] {
                (completion ? completionStarted : editStarted).fulfill()
                return result
            }
            return try await withCheckedThrowingContinuation { continuation in
                pending[completion] = continuation
                (completion ? completionStarted : editStarted).fulfill()
            }
        }

        func finish(completion: Bool, data: Data) {
            guard completions[completion] == nil else { return }
            let result: (Data, URLResponse) = (
                data, HTTPURLResponse(url: URL(string: "https://reminders.invalid/rest/v1/reminders")!,
                                      statusCode: 200, httpVersion: nil, headerFields: nil)!
            )
            completions[completion] = result
            pending.removeValue(forKey: completion)?.resume(returning: result)
        }
    }

    private func assertRejected(
        _ data: Data, original: Reminder? = nil, mutation: Mutation,
        status: Int = 200, message: String
    ) async throws {
        let reminder = original ?? sample()
        let fixture = Fixture(data: data, status: status, method: mutation == .reopen ? "POST" : "PATCH")
        defer { fixture.cleanUp() }
        try await fixture.signInAndSeed(reminder)
        let cachedBytes = fixture.defaults.data(forKey: "cached-reminders")
        do {
            _ = try await mutation.perform(fixture.store, id: reminder.id)
            XCTFail("Unacknowledged mutation must throw")
        } catch {
            XCTAssertEqual(error.localizedDescription, message)
        }
        XCTAssertEqual(fixture.defaults.data(forKey: "cached-reminders"), cachedBytes)
    }

    private enum Mutation: CaseIterable {
        case complete, edit, reopen

        func perform(_ store: ReminderStore, id: UUID) async throws -> [Reminder] {
            switch self {
            case .complete: return try await store.markDone(id: id)
            case .edit: return try await store.update(id: id, text: "Client text")
            case .reopen: return try await store.update(id: id, isDone: false)
            }
        }
    }

    private func sample(id: UUID = UUID(), userID: UUID = UUID()) -> Reminder {
        Reminder(id: id, userID: userID, text: "Original", sortOrder: 0, isDone: false,
                 createdAt: Date(timeIntervalSince1970: 1_775_000_000))
    }

    private struct Fixture {
        let suiteName = "ReminderStoreAcknowledgementTests.\(UUID().uuidString)"
        let defaults: UserDefaults
        let store: ReminderStore

        init(data: Data, status: Int = 200, method: String = "PATCH", transportFailure: Bool = false) {
            defaults = UserDefaults(suiteName: suiteName)!
            store = ReminderStore(
                defaults: defaults, credentials: MemorySessionCredentials(), serviceURL: URL(string: "https://reminders.invalid")!,
                anonKey: "test-anon-key",
                requestData: { request in
                    XCTAssertEqual(request.httpMethod, method, "Mutation must not issue a followup GET")
                    XCTAssertEqual(request.value(forHTTPHeaderField: "Prefer"), "return=representation")
                    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer test-token")
                    if transportFailure { throw URLError(.timedOut) }
                    return (data, HTTPURLResponse(url: request.url!, statusCode: status,
                                                 httpVersion: nil, headerFields: nil)!)
                }
            )
        }

        func signInAndSeed(_ reminder: Reminder) async throws {
            try await store.saveSession(accessToken: "test-token", refreshToken: "test-refresh",
                                        expiresAt: Date().addingTimeInterval(3600), userID: reminder.userID)
            defaults.set(try ReminderJSON.encoder.encode([reminder]), forKey: "cached-reminders")
        }

        func cleanUp() { defaults.removePersistentDomain(forName: suiteName) }
    }
}
