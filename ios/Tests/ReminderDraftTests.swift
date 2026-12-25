import XCTest
@testable import LazyMansReminders

final class ReminderDraftTests: XCTestCase {
    private let ownerID = UUID()

    func testFailureRestoresSubmittedTextWhenComposerWasNotEdited() {
        var draft = ReminderDraft()
        draft.edit("  Buy milk\n")

        let submission = draft.beginSubmission(ownerID: ownerID)!

        XCTAssertEqual(submission.text, "Buy milk")
        XCTAssertEqual(draft.text, "")
        XCTAssertTrue(draft.isSubmitting)
        XCTAssertFalse(draft.canSubmit)

        draft.finishSubmission(id: submission.id, succeeded: false)

        XCTAssertEqual(draft.text, "Buy milk")
        XCTAssertTrue(draft.canRetry(ownerID: ownerID))
        XCTAssertFalse(draft.isSubmitting)
        XCTAssertTrue(draft.canSubmit)
    }

    func testFailurePreservesNewDraftTypedDuringSubmission() {
        var draft = ReminderDraft()
        draft.edit("Buy milk")
        let submission = draft.beginSubmission(ownerID: ownerID)!
        draft.edit("  Call Mum\n")
        XCTAssertFalse(draft.canSubmit)

        draft.finishSubmission(id: submission.id, succeeded: false)

        XCTAssertEqual(draft.text, "  Call Mum\n")
        XCTAssertTrue(draft.canSubmit)
    }

    func testFailurePreservesIntentionalClearAfterTyping() {
        var draft = ReminderDraft()
        draft.edit("Buy milk")
        let submission = draft.beginSubmission(ownerID: ownerID)!
        draft.edit("Call Mum")
        draft.edit("")

        draft.finishSubmission(id: submission.id, succeeded: false)

        XCTAssertEqual(draft.text, "")
        XCTAssertFalse(draft.canSubmit)
        XCTAssertFalse(draft.isSubmitting)
    }

    func testSuccessPreservesNewDraftTypedDuringSubmission() {
        var draft = ReminderDraft()
        draft.edit("Buy milk")
        let submission = draft.beginSubmission(ownerID: ownerID)!
        draft.edit("Call Mum")

        draft.finishSubmission(id: submission.id, succeeded: true)

        XCTAssertEqual(draft.text, "Call Mum")
        XCTAssertFalse(draft.isSubmitting)
        XCTAssertTrue(draft.canSubmit)
    }

    func testSuccessLeavesUneditedComposerEmpty() {
        var draft = ReminderDraft()
        draft.edit("Buy milk")
        let submission = draft.beginSubmission(ownerID: ownerID)!

        draft.finishSubmission(id: submission.id, succeeded: true)

        XCTAssertEqual(draft.text, "")
        XCTAssertFalse(draft.canSubmit)
        XCTAssertFalse(draft.isSubmitting)
    }

    func testNewDraftAndAccountChangeDiscardRetryIdentity() {
        var draft = ReminderDraft()
        draft.edit("Buy milk")
        let first = draft.beginSubmission(ownerID: ownerID)!
        draft.finishSubmission(id: first.id, succeeded: false)
        XCTAssertFalse(draft.canRetry(ownerID: UUID()))
        draft.edit("")
        draft.edit("Buy milk")
        let second = draft.beginSubmission(ownerID: ownerID)!
        XCTAssertNotEqual(first.id, second.id)
        XCTAssertFalse(second.isRetry)
        draft.finishSubmission(id: second.id, succeeded: false)
        draft.accountChanged()
        draft.edit("Buy milk")
        let third = draft.beginSubmission(ownerID: ownerID)!
        XCTAssertNotEqual(second.id, third.id)
        XCTAssertFalse(third.isRetry)
    }

    func testEmptyAndWhitespaceDraftsCannotSubmit() {
        var draft = ReminderDraft()
        XCTAssertNil(draft.beginSubmission(ownerID: ownerID))
        draft.edit(" \n\t ")

        XCTAssertFalse(draft.canSubmit)
        XCTAssertNil(draft.beginSubmission(ownerID: ownerID))
        XCTAssertFalse(draft.isSubmitting)
        XCTAssertEqual(draft.text, " \n\t ")
    }

    func testRepeatedSubmissionCannotReplacePendingReminderOrNewDraft() {
        var draft = ReminderDraft()
        draft.edit("Buy milk")
        let submission = draft.beginSubmission(ownerID: ownerID)!
        draft.edit("Call Mum")

        XCTAssertNil(draft.beginSubmission(ownerID: ownerID))
        draft.finishSubmission(id: submission.id, succeeded: false)

        let next = draft.beginSubmission(ownerID: ownerID)!
        XCTAssertEqual(next.text, "Call Mum")
        draft.finishSubmission(id: next.id, succeeded: false)
        XCTAssertEqual(draft.text, "Call Mum")
    }

    func testEditsFromPreviousSubmissionDoNotSuppressLaterRestoration() {
        var draft = ReminderDraft()
        draft.edit("Buy milk")
        let submission = draft.beginSubmission(ownerID: ownerID)!
        draft.edit("Call Mum")
        draft.finishSubmission(id: submission.id, succeeded: true)
        let next = draft.beginSubmission(ownerID: ownerID)!
        XCTAssertEqual(next.text, "Call Mum")

        draft.finishSubmission(id: next.id, succeeded: false)

        XCTAssertEqual(draft.text, "Call Mum")
        XCTAssertTrue(draft.canSubmit)
    }
}
