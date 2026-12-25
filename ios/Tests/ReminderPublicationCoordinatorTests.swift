import Foundation
import XCTest
@testable import LazyMansReminders

final class ReminderPublicationCoordinatorTests: XCTestCase {
    @MainActor
    func testAccountReplacementClearsBothSurfacesBeforeFailedOrCancelledFetch() async throws {
        for cancelled in [false, true] {
            let old = sample("Account A")
            let fixture = Fixture(reminders: [old], pause: nil)
            try await fixture.coordinator.apply([old])
            let gate = AuthSessionGate()
            await gate.withLock {
                await gate.shareIdentity(
                    previousUserID: old.userID, nextUserID: UUID(),
                    clearUserData: { await fixture.surfaces.setCache([]) },
                    clearBoard: { try! await fixture.coordinator.clear() },
                    share: {
                        let snapshot = await fixture.surfaces.snapshot()
                        XCTAssertTrue(snapshot.activity.isEmpty)
                        XCTAssertTrue(snapshot.indexed.isEmpty)
                        let cache = await fixture.surfaces.load()
                        XCTAssertTrue(cache.isEmpty)
                    }
                )
            }
            let refresh = Task {
                if cancelled { withUnsafeCurrentTask { $0?.cancel() } }
                return try await fixture.coordinator.refresh { throw URLError(.notConnectedToInternet) }
            }
            do {
                _ = try await refresh.value
                XCTFail("Expected failed or cancelled replacement-account fetch")
            } catch {}
            let snapshot = await fixture.surfaces.snapshot()
            XCTAssertTrue(snapshot.activity.isEmpty)
            XCTAssertTrue(snapshot.indexed.isEmpty)
            XCTAssertEqual(snapshot.transactions, [.board(notify: true), .clear])
        }
    }

    func testWarmForegroundRestoresExpiredActivityBeforeFetching() async throws {
        let reminder = sample("Saved board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        try await fixture.coordinator.apply([reminder])
        await fixture.surfaces.expireActivity()
        let result = try await fixture.coordinator.refresh {
            let beforeFetch = await fixture.surfaces.snapshot()
            XCTAssertEqual(beforeFetch.activity, [reminder])
            return [reminder]
        }
        XCTAssertEqual(result, [reminder])
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.activity, [reminder])
        XCTAssertEqual(snapshot.replacements, 1, "Unchanged warm refresh must still restore activity without reindexing")
        XCTAssertEqual(Array(snapshot.transactions.suffix(2)), [.board(notify: false), .board(notify: false)])
    }

    func testColdForegroundIndexesIdenticalCachedAndFetchedBoardOnce() async throws {
        let reminder = sample("Saved board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        _ = try await fixture.coordinator.refresh { [reminder] }
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.replacements, 1)
        XCTAssertEqual(snapshot.published.count, 2)
    }

    func testChangedContentAndOwnerReplaceSpotlight() async throws {
        let original = sample("Original")
        var edited = original
        edited.text = "Edited"
        let otherOwner = Reminder(
            id: edited.id, userID: UUID(), text: edited.text,
            sortOrder: edited.sortOrder, isDone: edited.isDone, createdAt: edited.createdAt
        )
        let fixture = Fixture(reminders: [original], pause: nil)
        for reminder in [original, edited, otherOwner] {
            await fixture.surfaces.setCache([reminder])
            try await fixture.coordinator.apply([reminder])
        }
        await fixture.surfaces.setCache([])
        try await fixture.coordinator.apply([])
        try await fixture.coordinator.apply([])
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.replacements, 4)
        XCTAssertTrue(snapshot.indexed.isEmpty)
    }

    func testExplicitCleanupAndReindexBypassSnapshot() async throws {
        let reminder = sample("Saved board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        try await fixture.coordinator.apply([reminder])
        try await fixture.coordinator.reindexAll()
        try await fixture.coordinator.apply([reminder])
        try await fixture.coordinator.reindex(identifiers: [reminder.id])
        try await fixture.coordinator.apply([reminder])
        try await fixture.coordinator.clear()
        try await fixture.coordinator.clear()
        try await fixture.coordinator.apply([reminder])
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.replacements, 7)
        XCTAssertEqual(snapshot.indexed, [reminder])
    }

    func testFailedReplacementRetriesEvenWhenReturningToPreviousSnapshot() async throws {
        let state = ReminderSpotlightSnapshot()
        let calls = ReplacementCalls()
        let original = sample("Original")
        var edited = original
        edited.text = "Edited"
        try await state.replace([original]) { _ in await calls.record() }
        do {
            try await state.replace([edited]) { _ in
                await calls.record()
                throw FakeFailure()
            }
            XCTFail("Expected indexing failure")
        } catch {}
        try await state.replace([original]) { _ in await calls.record() }
        await state.invalidate()
        do {
            try await state.replace([original]) { _ in
                await calls.record()
                throw FakeFailure()
            }
        } catch {}
        try await state.replace([original]) { _ in await calls.record() }
        let count = await calls.count
        XCTAssertEqual(count, 5)
    }

    private actor ReplacementCalls {
        var count = 0
        func record() { count += 1 }
    }

    func testOfflineColdLaunchRestoresTheSavedBoard() async throws {
        let reminder = sample("Offline board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        do {
            _ = try await fixture.coordinator.refresh { throw URLError(.notConnectedToInternet) }
            XCTFail("Network failure must remain visible to the caller")
        } catch {
            XCTAssertTrue(error is URLError)
        }
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.activity, [reminder])
        XCTAssertEqual(snapshot.published, [[reminder], [reminder]])
    }

    func testFailedFetchRetriesAnUnsuccessfulInitialActivityStart() async throws {
        let reminder = sample("Saved offline board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        do {
            _ = try await fixture.coordinator.refresh {
                // Model Activity.request failing without changing the saved board.
                await fixture.surfaces.expireActivity()
                throw URLError(.notConnectedToInternet)
            }
            XCTFail("Expected fetch failure")
        } catch {}
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.activity, [reminder])
        XCTAssertEqual(snapshot.published, [[reminder], [reminder]])
    }

    func testExplicitReopenRestoresCacheWithoutFetchingOrSharedCredentials() async throws {
        let reminder = sample("Saved board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        try await fixture.coordinator.restoreCachedBoard(for: reminder.userID)
        await fixture.surfaces.expireActivity()
        try await fixture.coordinator.restoreCachedBoard(for: reminder.userID)
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.activity, [reminder])
        XCTAssertEqual(snapshot.published, [[reminder], [reminder]])
    }

    func testBackgroundPublicationDisallowsStartAndExplicitReopenAllowsIt() async throws {
        let reminder = sample("Saved board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        try await fixture.coordinator.apply([reminder], allowStart: false)
        try await fixture.coordinator.restoreCachedBoard(for: reminder.userID)
        await fixture.surfaces.setCache([])
        try await fixture.coordinator.apply([], allowStart: false)
        try await fixture.coordinator.clear()
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.transactions, [
            .board(notify: true, allowStart: false),
            .board(notify: false, allowStart: true),
            .board(notify: true, allowStart: false),
            .clear
        ])
        XCTAssertEqual(snapshot.published, [[reminder], [reminder], [], []])
    }

    func testExplicitReopenSkipsAnotherAccountsCacheAndEmptyCache() async throws {
        let reminder = sample("Old account")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        try await fixture.coordinator.restoreCachedBoard(for: UUID())
        await fixture.surfaces.setCache([])
        try await fixture.coordinator.restoreCachedBoard(for: reminder.userID)
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertTrue(snapshot.transactions.isEmpty)
    }

    func testFailureRetryReadsCacheAfterAccountCleanup() async throws {
        let reminder = sample("Old account")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        do {
            _ = try await fixture.coordinator.refresh {
                await fixture.surfaces.setCache([])
                try await fixture.coordinator.clear()
                throw FakeFailure()
            }
        } catch {}
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.published, [[reminder], []])
        XCTAssertTrue(snapshot.activity.isEmpty)
    }

    func testFailedRefreshWithAnEmptyCacheDoesNotEndAnActivity() async throws {
        let reminder = sample("Still valid activity")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        try await fixture.coordinator.apply([reminder])
        await fixture.surfaces.setCache([])
        do {
            _ = try await fixture.coordinator.refresh { throw FakeFailure() }
            XCTFail("Expected refresh failure")
        } catch {}
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.transactions, [.board(notify: true)])
        XCTAssertEqual(snapshot.activity, [reminder])
    }

    func testSuccessfulEmptyRefreshClearsTheSavedActivity() async throws {
        let reminder = sample("Completed remotely")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        _ = try await fixture.coordinator.refresh {
            await fixture.surfaces.setCache([])
            return []
        }
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.published, [[reminder], []])
        XCTAssertTrue(snapshot.activity.isEmpty)
        XCTAssertEqual(snapshot.transactions, [.board(notify: false), .board(notify: false)])
    }

    func testSuccessfulEmptyRefreshPublishesEvenWithAnEmptyCache() async throws {
        let fixture = Fixture(reminders: [], pause: nil)
        _ = try await fixture.coordinator.refresh { [] }
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.published, [[]])
        XCTAssertEqual(snapshot.transactions, [.board(notify: false)])
    }

    func testLastCompletionFromAppOrIntentPublishesBoardInsteadOfAccountCleanup() async throws {
        for notify in [false, true] {
            let reminder = sample("Last reminder")
            let fixture = Fixture(reminders: [reminder], pause: nil)
            try await fixture.coordinator.apply([reminder])
            await fixture.surfaces.setCache([])
            try await fixture.coordinator.apply([], notify: notify)
            let cleared = await fixture.surfaces.snapshot()
            XCTAssertEqual(cleared.published, [[reminder], []])
            XCTAssertEqual(cleared.transactions, [.board(notify: true), .board(notify: notify)])

            let added = sample("New reminder")
            await fixture.surfaces.setCache([added])
            try await fixture.coordinator.apply([added], notify: notify)
            let restored = await fixture.surfaces.snapshot()
            XCTAssertEqual(restored.activity, [added])
        }
    }

    func testSignOutUsesExplicitCleanupRatherThanAnEmptyBoardPublication() async throws {
        let reminder = sample("Signed-out account")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        try await fixture.coordinator.apply([reminder])
        try await fixture.coordinator.clear()
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.transactions, [.board(notify: true), .clear])
        XCTAssertEqual(snapshot.published, [[reminder], []])
        XCTAssertTrue(snapshot.activity.isEmpty)
    }

    func testForegroundRefreshCannotPublishOldResultAfterAccountCleanup() async throws {
        let old = sample("Account A")
        let replacement = sample("Account B")
        let fixture = Fixture(reminders: [old], pause: nil)
        let result = try await fixture.coordinator.refresh {
            await fixture.surfaces.setCache([])
            try await fixture.coordinator.clear()
            await fixture.surfaces.setCache([replacement])
            return [old]
        }
        XCTAssertEqual(result, [replacement])
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.published, [[old], [], [replacement]])
        XCTAssertEqual(snapshot.activity, [replacement])
    }

    func testCancelledRefreshCannotRestoreAnActivity() async throws {
        let reminder = sample("Saved board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await fixture.coordinator.refresh { [reminder] }
        }
        do {
            _ = try await task.value
            XCTFail("Expected cancellation")
        } catch {
            XCTAssertTrue(error is CancellationError)
        }
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertTrue(snapshot.published.isEmpty)
    }

    func testCancelledReopenWaitingForPublicationCannotRestoreActivity() async throws {
        let reminder = sample("Saved board")
        let fixture = Fixture(reminders: [reminder])
        let first = Task { try await fixture.coordinator.apply([reminder]) }
        await fulfillment(of: [fixture.paused], timeout: 3)
        let reopen = Task { try await fixture.coordinator.restoreCachedBoard(for: reminder.userID) }
        await waitForQueue(1, on: fixture.coordinator)
        reopen.cancel()
        await fixture.surfaces.resume()
        try await first.value
        do {
            try await reopen.value
            XCTFail("Expected cancellation")
        } catch { XCTAssertTrue(error is CancellationError) }
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.published, [[reminder]])
    }

    func testCancelledCleanupStillEndsTheBoard() async throws {
        let reminder = sample("Saved board")
        let fixture = Fixture(reminders: [reminder], pause: nil)
        try await fixture.coordinator.apply([reminder])
        let cleanup = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            try await fixture.coordinator.clear()
        }
        try await cleanup.value
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertTrue(snapshot.activity.isEmpty)
    }

    func testReleaseBeforePublicationPausesIsRemembered() async throws {
        for pause in [Pause.beforeIndex, .beforeActivity] {
            let reminder = sample("Saved board")
            let fixture = Fixture(reminders: [reminder], pause: pause)
            await fixture.surfaces.resume()
            let completed = expectation(description: "Publication completes after early release")
            let first = Task {
                defer { completed.fulfill() }
                try await fixture.coordinator.apply([reminder])
            }
            await fulfillment(of: [fixture.paused], timeout: 3)
            let result = await XCTWaiter.fulfillment(of: [completed], timeout: 3)
            XCTAssertEqual(result, .completed)
            // Unblock the old implementation on regression, without awaiting a stalled task.
            await fixture.surfaces.resume()
            if result == .completed {
                try await first.value
                let snapshot = await fixture.surfaces.snapshot()
                XCTAssertEqual(snapshot.indexed, [reminder])
                XCTAssertEqual(snapshot.activity, [reminder])
            }
        }
    }

    func testCleanupWaitsForOldPublicationPausedBeforeSpotlightIndex() async throws {
        try await checkCleanupWaits(pause: .beforeIndex)
    }

    func testCleanupWaitsForOldPublicationPausedBeforeLiveActivityStart() async throws {
        try await checkCleanupWaits(pause: .beforeActivity)
    }

    func testQueuedCleanupThenApplyLoadsReplacementAccountsCache() async throws {
        let old = sample("Account A")
        let replacement = sample("Account B")
        let fixture = Fixture(reminders: [old])
        let first = Task { try await fixture.coordinator.apply([old]) }
        await fulfillment(of: [fixture.paused], timeout: 3)
        await fixture.surfaces.setCache([])
        let cleanup = Task { try await fixture.coordinator.clear() }
        await waitForQueue(1, on: fixture.coordinator)
        let delayed = Task { try await fixture.coordinator.apply([old], notify: false) }
        await waitForQueue(2, on: fixture.coordinator)
        await fixture.surfaces.setCache([replacement])
        await fixture.surfaces.resume()
        try await first.value
        try await cleanup.value
        try await delayed.value
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.transactions, [.board(notify: true), .clear, .board(notify: false)])
        XCTAssertEqual(snapshot.indexed, [replacement])
        XCTAssertEqual(snapshot.activity, [replacement])
        XCTAssertEqual(snapshot.published, [[old], [], [replacement]])
    }

    func testStaleApplyAfterCompletedCleanupCannotRestoreOldReminders() async throws {
        let old = sample("Account A")
        let fixture = Fixture(reminders: [], pause: nil)
        try await fixture.coordinator.clear()
        try await fixture.coordinator.apply([old])
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.published, [[], []])
        XCTAssertTrue(snapshot.indexed.isEmpty)
        XCTAssertTrue(snapshot.activity.isEmpty)
    }

    func testReindexPathsShareCleanupGateAndReadCurrentCache() async throws {
        let old = sample("Account A")
        let replacement = sample("Account B", id: old.id)
        let other = sample("Another B reminder", userID: replacement.userID)
        let fixture = Fixture(reminders: [old])
        let first = Task { try await fixture.coordinator.reindexAll() }
        await fulfillment(of: [fixture.paused], timeout: 3)
        await fixture.surfaces.setCache([])
        let cleanup = Task { try await fixture.coordinator.clear() }
        await waitForQueue(1, on: fixture.coordinator)
        let partial = Task { try await fixture.coordinator.reindex(identifiers: [old.id]) }
        await waitForQueue(2, on: fixture.coordinator)
        let full = Task { try await fixture.coordinator.reindexAll() }
        await waitForQueue(3, on: fixture.coordinator)
        await fixture.surfaces.setCache([replacement, other])
        let beforeResume = await fixture.surfaces.snapshot()
        XCTAssertEqual(beforeResume.loads, 1, "Queued work must not capture the old cache")
        await fixture.surfaces.resume()
        try await first.value
        try await cleanup.value
        try await partial.value
        try await full.value
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.transactions, [.replaceIndex, .clear, .index, .replaceIndex])
        XCTAssertEqual(snapshot.published, [[old], [], [replacement], [replacement, other]])
        XCTAssertEqual(snapshot.indexed, [replacement, other])
        XCTAssertTrue(snapshot.activity.isEmpty, "Reindexing must only publish Spotlight")
    }

    func testIdentifierReindexPreservesUnrelatedItemsAndDoesNotReplaceAll() async throws {
        let unrelated = sample("Already indexed")
        let requested = sample("Requested", userID: unrelated.userID)
        let fixture = Fixture(reminders: [unrelated], pause: nil)
        try await fixture.coordinator.reindexAll()
        await fixture.surfaces.setCache([requested])
        try await fixture.coordinator.reindex(identifiers: [requested.id, UUID()])
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.indexed, [unrelated, requested])
        XCTAssertEqual(snapshot.published.last, [requested])
    }

    func testThrowingReindexReleasesGateForQueuedCleanup() async throws {
        let old = sample("Account A")
        let fixture = Fixture(reminders: [old], failFirst: true)
        let first = Task { try await fixture.coordinator.reindex(identifiers: [old.id]) }
        await fulfillment(of: [fixture.paused], timeout: 3)
        await fixture.surfaces.setCache([])
        let cleanup = Task { try await fixture.coordinator.clear() }
        await waitForQueue(1, on: fixture.coordinator)
        await fixture.surfaces.resume()
        do {
            try await first.value
            XCTFail("Reindex errors must propagate")
        } catch {
            XCTAssertTrue(error is FakeFailure)
        }
        try await cleanup.value
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.transactions, [.index, .clear])
        XCTAssertTrue(snapshot.indexed.isEmpty)
        XCTAssertTrue(snapshot.activity.isEmpty)
    }

    private func checkCleanupWaits(pause: Pause) async throws {
        let old = sample("Account A")
        let fixture = Fixture(reminders: [old], pause: pause)
        let first = Task { try await fixture.coordinator.apply([old]) }
        await fulfillment(of: [fixture.paused], timeout: 3)
        await fixture.surfaces.setCache([])
        let cleanup = Task { try await fixture.coordinator.clear() }
        await waitForQueue(1, on: fixture.coordinator)
        let suspended = await fixture.surfaces.snapshot()
        XCTAssertEqual(suspended.transactions, [.board(notify: true)])
        XCTAssertEqual(suspended.loads, 1)
        await fixture.surfaces.resume()
        try await first.value
        try await cleanup.value
        let snapshot = await fixture.surfaces.snapshot()
        XCTAssertEqual(snapshot.transactions, [.board(notify: true), .clear])
        XCTAssertEqual(snapshot.published, [[old], []])
        XCTAssertTrue(snapshot.indexed.isEmpty)
        XCTAssertTrue(snapshot.activity.isEmpty)
    }

    private func waitForQueue(_ count: Int, on coordinator: ReminderPublicationCoordinator) async {
        for _ in 0..<10_000 {
            if await coordinator.queuedPublicationCount == count { return }
            await Task.yield()
        }
        XCTFail("Publication did not enter the queue")
    }

    private func sample(_ text: String, id: UUID = UUID(), userID: UUID = UUID()) -> Reminder {
        Reminder(id: id, userID: userID, text: text, sortOrder: 0, isDone: false, createdAt: Date())
    }

    private enum Pause { case beforeActivity, beforeIndex }
    private struct FakeFailure: Error {}

    private struct Fixture {
        let paused: XCTestExpectation
        let surfaces: FakeSurfaces
        let coordinator: ReminderPublicationCoordinator

        init(reminders: [Reminder], pause: Pause? = .beforeIndex, failFirst: Bool = false) {
            let paused = XCTestExpectation(description: "Old publication suspended")
            self.paused = paused
            let surfaces = FakeSurfaces(cache: reminders, paused: paused, pause: pause, failFirst: failFirst)
            self.surfaces = surfaces
            coordinator = ReminderPublicationCoordinator(
                load: { await surfaces.load() },
                publish: { try await surfaces.publish($0, $1) }
            )
        }
    }

    private actor FakeSurfaces {
        typealias Publication = ReminderPublicationCoordinator.Publication
        struct Snapshot {
            let replacements: Int
            let loads: Int
            let transactions: [Publication]
            let published: [[Reminder]]
            let activity: [Reminder]
            let indexed: [Reminder]
        }

        private var cache: [Reminder]
        private let paused: XCTestExpectation
        private let pause: Pause?
        private let failFirst: Bool
        private var pending: CheckedContinuation<Void, Never>?
        private var released = false
        private let spotlightSnapshot = ReminderSpotlightSnapshot()
        private var replacements = 0
        private var loads = 0
        private var transactions: [Publication] = []
        private var published: [[Reminder]] = []
        private var activity: [Reminder] = []
        private var indexed: [Reminder] = []

        init(cache: [Reminder], paused: XCTestExpectation, pause: Pause?, failFirst: Bool) {
            self.cache = cache
            self.paused = paused
            self.pause = pause
            self.failFirst = failFirst
        }

        func load() -> [Reminder] {
            loads += 1
            return cache
        }
        func setCache(_ reminders: [Reminder]) { cache = reminders }
        func expireActivity() { activity = [] }

        func publish(_ reminders: [Reminder], _ publication: Publication) async throws {
            let isFirst = transactions.isEmpty
            transactions.append(publication)
            published.append(reminders)
            if isFirst && pause == .beforeActivity { await suspend() }
            switch publication {
            case .board, .clear: activity = reminders
            case .index, .replaceIndex: break
            }
            switch publication {
            case .board, .clear:
                try await spotlightSnapshot.replace(reminders, force: publication == .clear) {
                    try await self.replaceIndex($0, isFirst: isFirst)
                }
            case .index, .replaceIndex:
                await spotlightSnapshot.invalidate()
                try await replaceIndex(reminders, isFirst: isFirst, partial: publication == .index)
            }
        }

        private func replaceIndex(_ reminders: [Reminder], isFirst: Bool, partial: Bool = false) async throws {
            if !partial {
                replacements += 1
                indexed = []
            }
            if isFirst && pause == .beforeIndex { await suspend() }
            if isFirst && failFirst { throw FakeFailure() }
            indexed.removeAll { item in reminders.contains { $0.id == item.id } }
            indexed.append(contentsOf: reminders.filter { !$0.isDone })
        }

        private func suspend() async {
            if released {
                paused.fulfill()
                return
            }
            await withCheckedContinuation { continuation in
                pending = continuation
                paused.fulfill()
            }
        }

        func resume() {
            released = true
            pending?.resume()
            pending = nil
        }

        func snapshot() -> Snapshot {
            Snapshot(replacements: replacements, loads: loads, transactions: transactions, published: published, activity: activity, indexed: indexed)
        }
    }
}
