import Foundation

struct ReminderDraft {
    struct Submission {
        let text: String
        let ownerID: UUID
        let id: UUID
        let isRetry: Bool
    }

    private(set) var text = ""
    private var submitted: Submission?
    private var unresolved: Submission?
    private var editedDuringSubmission = false

    var isSubmitting: Bool { submitted != nil }

    var canSubmit: Bool {
        !isSubmitting && !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    mutating func edit(_ text: String) {
        if self.text != text { unresolved = nil }
        self.text = text
        if isSubmitting {
            editedDuringSubmission = true
        }
    }

    func canRetry(ownerID: UUID?) -> Bool {
        unresolved != nil && unresolved?.ownerID == ownerID
    }

    mutating func accountChanged() {
        self = ReminderDraft()
    }

    mutating func beginSubmission(ownerID: UUID) -> Submission? {
        guard canSubmit else { return nil }
        let value = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let retryID = canRetry(ownerID: ownerID) ? unresolved?.id : nil
        let submission = Submission(text: value, ownerID: ownerID,
                                    id: retryID ?? UUID(), isRetry: retryID != nil)
        submitted = submission
        unresolved = nil
        editedDuringSubmission = false
        text = ""
        return submission
    }

    mutating func finishSubmission(id: UUID, succeeded: Bool) {
        guard let submitted, submitted.id == id else { return }
        if !succeeded && !editedDuringSubmission {
            text = submitted.text
            unresolved = submitted
        }
        self.submitted = nil
        editedDuringSubmission = false
    }
}
