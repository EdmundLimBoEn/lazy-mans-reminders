import AppKit
import Foundation
import KeyboardShortcuts
import XCTest
@testable import NotepadMac

final class MacQuickAddTests: XCTestCase {
    func testRouteShowsThePanelOnlyWhenSignedInWithABoard() {
        XCTAssertEqual(MacQuickAddRoute.decide(isSignedIn: true, hasBoard: true), .showPanel)
        XCTAssertEqual(MacQuickAddRoute.decide(isSignedIn: false, hasBoard: false), .openMenuBar)
        XCTAssertEqual(MacQuickAddRoute.decide(isSignedIn: true, hasBoard: false), .openMenuBar)
    }

    func testFirstRunAsksOnceAndOnlyWithoutAShortcut() throws {
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "MacQuickAddTests-\(UUID().uuidString)"))
        let shortcut = KeyboardShortcuts.Shortcut(.n, modifiers: [.command, .control, .option, .shift])

        XCTAssertTrue(MacShortcutSetup.needsFirstRun(shortcut: nil, defaults: defaults))
        XCTAssertFalse(MacShortcutSetup.needsFirstRun(shortcut: shortcut, defaults: defaults))
        MacShortcutSetup.markSeen(defaults: defaults)
        XCTAssertFalse(MacShortcutSetup.needsFirstRun(shortcut: nil, defaults: defaults))
    }

    func testThereIsNoPresetShortcut() {
        XCTAssertNil(KeyboardShortcuts.Name.quickAdd.initialShortcut)
    }

    func testHyperkeyChordRoundTrips() throws {
        let hyper: NSEvent.ModifierFlags = [.command, .control, .option, .shift]
        let shortcut = KeyboardShortcuts.Shortcut(.n, modifiers: hyper)
        XCTAssertEqual(shortcut.modifiers, hyper)
        let decoded = try JSONDecoder().decode(
            KeyboardShortcuts.Shortcut.self, from: JSONEncoder().encode(shortcut)
        )
        XCTAssertEqual(decoded, shortcut)
    }

    @MainActor
    func testReturnAddsTheTrimmedTextAndDismisses() async {
        let backend = QuickAddBoard()
        let model = MacReminderModel(backend: backend)
        await model.refresh()
        var dismissals = 0
        let viewModel = MacQuickAddViewModel(model: model) { dismissals += 1 }

        viewModel.draft = "  Buy oat milk \n"
        await viewModel.submit()

        XCTAssertEqual(backend.added, ["Buy oat milk"])
        XCTAssertEqual(model.reminders.map(\.text), ["Buy oat milk"])
        XCTAssertEqual(dismissals, 1)
        XCTAssertEqual(viewModel.draft, "")
        XCTAssertNil(viewModel.errorText)
    }

    @MainActor
    func testFailedAddKeepsTheDraftAndStaysOpen() async {
        let backend = QuickAddBoard()
        let model = MacReminderModel(backend: backend)
        await model.refresh()
        var dismissals = 0
        let viewModel = MacQuickAddViewModel(model: model) { dismissals += 1 }

        backend.failure = URLError(.notConnectedToInternet)
        viewModel.draft = "Call Mum"
        await viewModel.submit()

        XCTAssertEqual(dismissals, 0)
        XCTAssertEqual(viewModel.draft, "Call Mum")
        XCTAssertNotNil(viewModel.errorText)
        XCTAssertTrue(backend.added.isEmpty)
    }

    @MainActor
    func testBlankTextIsRejectedWithoutDismissing() async {
        let backend = QuickAddBoard()
        let model = MacReminderModel(backend: backend)
        await model.refresh()
        var dismissals = 0
        let viewModel = MacQuickAddViewModel(model: model) { dismissals += 1 }

        viewModel.draft = "   "
        await viewModel.submit()

        XCTAssertEqual(dismissals, 0)
        XCTAssertTrue(backend.added.isEmpty)
        XCTAssertNotNil(viewModel.errorText)
    }

    @MainActor
    func testEscapeDismissesWithoutAdding() async {
        let backend = QuickAddBoard()
        let model = MacReminderModel(backend: backend)
        await model.refresh()
        var dismissals = 0
        let viewModel = MacQuickAddViewModel(model: model) { dismissals += 1 }

        viewModel.draft = "Never mind"
        viewModel.cancel()

        XCTAssertEqual(dismissals, 1)
        XCTAssertEqual(viewModel.draft, "")
        XCTAssertTrue(backend.added.isEmpty)
    }

    @MainActor
    func testFullBoardRefusesTheAddWithTheSharedHint() async {
        let backend = QuickAddBoard(count: ReminderBoardLimits.maxActive)
        let model = MacReminderModel(backend: backend)
        await model.refresh()
        let viewModel = MacQuickAddViewModel(model: model) {}

        XCTAssertEqual(viewModel.hintForFullBoard, ReminderBoardLimits.postItHint)
        viewModel.draft = "One too many"
        await viewModel.submit()
        XCTAssertTrue(backend.added.isEmpty)
        XCTAssertEqual(viewModel.draft, "One too many")
    }
}

@MainActor
private final class QuickAddBoard: MacBoardBackend {
    private let owner = UUID()
    private var reminders: [Reminder] = []
    let hasSession = true
    private(set) var added: [String] = []
    var failure: (any Error)?

    init(count: Int = 0) {
        for index in 0..<count { append("Reminder \(index + 1)") }
    }

    func refresh(performMaintenance: Bool) async throws -> [Reminder] { reminders }

    func add(_ text: String) async throws -> [Reminder] {
        if let failure { throw failure }
        added.append(text)
        append(text)
        return reminders
    }

    func complete(_ id: UUID) async throws -> [Reminder] {
        reminders.removeAll { $0.id == id }
        return reminders
    }

    func signOut() async { reminders = [] }

    private func append(_ text: String) {
        reminders.append(Reminder(
            id: UUID(), userID: owner, text: text, sortOrder: (reminders.last?.sortOrder ?? -1) + 1,
            isDone: false, createdAt: Date()
        ))
    }
}
