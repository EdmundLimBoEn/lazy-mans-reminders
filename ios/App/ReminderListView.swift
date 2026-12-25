import AppIntents
import SwiftUI
import UIKit

struct ReminderListView: View {
    @EnvironmentObject private var auth: AuthManager
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast
    @State private var hapticTick = 0
    @State private var errorTick = 0
    @State private var reminders: [Reminder] = []
    @State private var draft = ReminderDraft()
    @State private var isLoading = true
    @State private var hasLoaded = false
    @State private var error: String?
    @State private var completingIDs: Set<UUID> = []
    @State private var isReordering = false
    @State private var boardRevision = 0
    @State private var isDragging = false
    @State private var hasDeferredBoardUpdate = false
    @State private var showAccount = false
    @State private var clipboardSnapshot = ClipboardOfferPolicy.Snapshot()
    @State private var isAddingClipboard = false
    @AppStorage(ClipboardOfferPolicy.storageKey) private var clipboardLastHandledChangeCount = -1
    @AppStorage(BoardSetupTip.storageKey) private var setupTipDismissed = false
    @AppStorage(BoardDiscoveryNudge.web.shownKey) private var webNudgeShown = false
    @AppStorage(BoardDiscoveryNudge.web.dismissedKey) private var webNudgeDismissed = false
    @AppStorage(BoardDiscoveryNudge.agent.shownKey) private var agentNudgeShown = false
    @AppStorage(BoardDiscoveryNudge.agent.dismissedKey) private var agentNudgeDismissed = false
    @AppStorage(BoardDiscoveryNudge.successfulAdditionCountKey) private var successfulAdditionCount = 0
    @State private var nudgeVisit: BoardNudgeVisit?
    @State private var needsNudgeVisit = true
    @State private var hasSuccessfulBoardLoad = false
    @State private var activeRefreshCount = 0
    @State private var keyboardVisible = false
    @FocusState private var composerFocused: Bool
    @ScaledMetric(relativeTo: .body) private var addVisualSize: CGFloat = 28

    var body: some View {
        NavigationStack {
            Group {
                if isLoading && !hasLoaded && reminders.isEmpty {
                    AccessibleProgressView("Loading reminders")
                        .controlSize(.large)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if reminders.isEmpty, let error {
                    failedBoard(error)
                } else if reminders.isEmpty {
                    emptyBoard
                } else {
                    reminderList
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(.systemBackground))
            .navigationTitle("Your Board")
            .navigationBarTitleDisplayMode(.large)
            .modifier(BoardNavigationSubtitle(text: boardSubtitle))
            .safeAreaInset(edge: .bottom, spacing: 0) {
                composer
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if let error, !reminders.isEmpty {
                    BoardErrorBanner(message: error) {
                        self.error = nil
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        showAccount = true
                    } label: {
                        Label("Account", systemImage: "person.crop.circle")
                    }
                    .accessibilityHint("Sign out, privacy, and delete account")
                }
            }
            .refreshable { await refresh() }
            .task(id: scenePhase == .active && auth.isSharedSessionReady) {
                guard scenePhase == .active, auth.isSharedSessionReady else { return }
                if needsNudgeVisit {
                    nudgeVisit = BoardNudgeVisit(
                        setupTipDismissed: setupTipDismissed,
                        successfulAdditionCount: successfulAdditionCount,
                        webShown: webNudgeShown, webDismissed: webNudgeDismissed,
                        agentShown: agentNudgeShown, agentDismissed: agentNudgeDismissed
                    )
                    needsNudgeVisit = false
                    hasSuccessfulBoardLoad = false
                }
                await refresh()
                updateClipboardSnapshot()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active { clipboardSnapshot = .init() }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIPasteboard.changedNotification)) { _ in
                updateClipboardSnapshot()
            }
            .onChange(of: auth.session?.user.id) { _, _ in
                draft.accountChanged()
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .background { needsNudgeVisit = true }
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in
                keyboardVisible = true
            }
            .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { _ in
                keyboardVisible = false
            }
            .sensoryFeedback(.success, trigger: hapticTick)
            .sensoryFeedback(.error, trigger: errorTick)
            .onReceive(NotificationCenter.default.publisher(for: .didUpdateReminders)) { _ in
                hasDeferredBoardUpdate = true
                Task { await replayDeferredBoardUpdate() }
            }
            .task(id: isDragging || isReordering) {
                await replayDeferredBoardUpdate()
            }
            .sheet(isPresented: $showAccount) {
                AccountView()
                    .environmentObject(auth)
                    .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
                    .presentationDragIndicator(.visible)
                    .presentationContentInteraction(.scrolls)
            }
            .scrollDismissesKeyboard(.interactively)
        }
    }

    private var boardSubtitle: String {
        "\(reminders.count) of \(ReminderBoardLimits.maxActive)"
    }

    private var prefersSolidChrome: Bool {
        ReminderAccessibility.usesSolidBackground(
            reduceTransparency: reduceTransparency, increasedContrast: colorSchemeContrast == .increased
        )
    }

    private var emptyBoard: some View {
        ScrollView {
            VStack(spacing: 24) {
                ContentUnavailableView {
                    Label("All Clear", systemImage: "checkmark.circle")
                } description: {
                    Text("Nothing on your board. Add a reminder below.")
                }
                if BoardSetupTip.shouldShow(
                    hasLoaded: hasLoaded,
                    isBoardEmpty: reminders.isEmpty,
                    hasError: error != nil,
                    isDismissed: setupTipDismissed
                ) {
                    BoardSetupTipCard {
                        withAnimation(reduceMotion ? nil : .default) {
                            setupTipDismissed = true
                        }
                    }
                    .padding(.horizontal, 20)
                    .transition(.opacity)
                }
                discoveryNudge
                boardSiriTip
            }
            .frame(maxWidth: .infinity, minHeight: 320)
        }
    }

    private var visibleDiscoveryNudge: BoardDiscoveryNudge? {
        guard let nudgeVisit, let candidate = nudgeVisit.candidate else { return nil }
        let visibility = BoardNudgeVisit.Visibility(
            hasLoaded: hasSuccessfulBoardLoad,
            isLoading: isLoading || activeRefreshCount > 0,
            hasError: error != nil,
            isBoardEmpty: reminders.isEmpty,
            isEditing: composerFocused || !draft.text.isEmpty || draft.isSubmitting
                || isDragging || isReordering || !completingIDs.isEmpty || showClipboardOffer,
            isKeyboardVisible: keyboardVisible,
            isPresentingConsent: auth.isAuthenticating || auth.isRestoringSession || !auth.isSharedSessionReady,
            isAccountPresented: showAccount,
            isActive: scenePhase == .active && !needsNudgeVisit,
            isShowingSetupTip: reminders.isEmpty && !setupTipDismissed
        )
        let dismissed = candidate == .web ? webNudgeDismissed : agentNudgeDismissed
        return nudgeVisit.shouldShow(visibility, isDismissed: dismissed) ? candidate : nil
    }

    @ViewBuilder
    private var discoveryNudge: some View {
        if let nudge = visibleDiscoveryNudge {
            BoardDiscoveryNudgeCard(nudge: nudge) {
                if nudge == .web {
                    webNudgeDismissed = true
                } else {
                    agentNudgeDismissed = true
                }
            }
            .padding(.horizontal, 20)
            .padding(.vertical, 8)
            .onAppear {
                // Keep this visit's card available until dismissed; never show it
                // on another visit, even if the user simply leaves it alone.
                if nudge == .web { webNudgeShown = true } else { agentNudgeShown = true }
            }
        }
    }

    @ViewBuilder
    private var boardSiriTip: some View {
#if LMR_REMINDERS_SCHEMA
        if #available(iOS 27.0, *) {
            SiriTipView(intent: ListRemindersIntent())
                .padding(.horizontal, 20)
        }
#else
        SiriTipView(intent: ListRemindersIntent())
            .padding(.horizontal, 20)
#endif
    }

    private func failedBoard(_ message: String) -> some View {
        ScrollView {
            ContentUnavailableView {
                Label("Couldn’t Load Board", systemImage: "exclamationmark.triangle")
            } description: {
                Text(message)
            } actions: {
                Button {
                    Task { await refresh() }
                } label: {
                    if isLoading {
                        AccessibleProgressView()
                            .controlSize(.regular)
                    } else {
                        Text("Try Again")
                    }
                }
                .disabled(isLoading)
                .accessibilityLabel("Try Again")
                .accessibilityValue(ReminderAccessibility.progressValue(isBusy: isLoading))
            }
            .frame(maxWidth: .infinity, minHeight: 320)
        }
    }

    private var reminderList: some View {
        ReorderableReminderList(
            reminders: reminders,
            completingIDs: completingIDs,
            isEnabled: !reorderDisabled,
            footerID: visibleDiscoveryNudge?.rawValue,
            onMove: moveReminders,
            onDragChanged: { dragging in
                isDragging = dragging
                if dragging {
                    boardRevision += 1
                    composerFocused = false
                }
            },
            onComplete: { reminder in Task { await markDone(reminder) } },
            onRefresh: { await refresh() }
        ) { reminder in
            ReminderRow(
                reminder: reminder,
                isCompleting: completingIDs.contains(reminder.id)
            ) {
                Task { await markDone(reminder) }
            }
            .reminderOnscreenIdentity(reminder.id)
        } footer: {
            discoveryNudge
        }
        .modifier(BoardScrollEdge())
    }

    private var composer: some View {
        VStack(alignment: .leading, spacing: 8) {
            if showClipboardOffer {
                let offeredChangeCount = clipboardSnapshot.changeCount
                ClipboardOfferCard { strings in
                    Task { await addFromClipboard(strings, changeCount: offeredChangeCount) }
                } onDismiss: {
                    clipboardLastHandledChangeCount = max(clipboardLastHandledChangeCount, offeredChangeCount)
                }
            }
            if atCapacity {
                Text(ReminderBoardLimits.postItHint)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.horizontal, 2)
                    .accessibilityAddTraits(.isStaticText)
            }

            HStack(alignment: .center, spacing: 8) {
                TextField(
                    atCapacity ? "Board full — combine lines instead" : "New reminder",
                    text: Binding(get: { draft.text }, set: { draft.edit($0) }),
                    axis: .vertical
                )
                .font(.body)
                .tint(.primary)
                .lineLimit(1...(dynamicTypeSize.isAccessibilitySize ? 2 : 4))
                .textInputAutocapitalization(.sentences)
                .focused($composerFocused)
                .disabled(atCapacity || isReordering || isDragging || draft.isSubmitting || isAddingClipboard)
                .submitLabel(.return)
                .accessibilityLabel("New reminder")
                .accessibilityHint(
                    atCapacity
                        ? "Board is full. Complete a reminder or combine lines."
                        : "Adds a reminder to your board and Lock Screen"
                )
                .onSubmit { Task { await addReminder() } }

                if ComposerKeyboardDismiss.isVisible(focused: composerFocused) {
                    Button { composerFocused = false } label: {
                        Image(systemName: "keyboard.chevron.compact.down")
                            .font(.subheadline)
                            .foregroundStyle(.secondary)
                            .frame(width: 32, height: 44)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Done")
                    .accessibilityHint("Dismisses the keyboard")
                    .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                    .transition(.opacity)
                }

                Button {
                    Task { await addReminder() }
                } label: {
                    Group {
                        if draft.isSubmitting {
                            AccessibleProgressView()
                                .controlSize(.small)
                                .accessibilityHidden(true)
                        } else {
                            Image(systemName: "arrow.up")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(canAdd ? Color(.systemBackground) : Color(.tertiaryLabel))
                                .accessibilityHidden(true)
                        }
                    }
                    .frame(width: min(44, addVisualSize), height: min(44, addVisualSize))
                    .background {
                        Circle()
                            .fill(canAdd ? Color.primary : Color(.quaternarySystemFill))
                    }
                    .frame(width: addHitSize, height: addHitSize)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canAdd)
                .accessibilityLabel("Add reminder")
                .accessibilityValue(ReminderAccessibility.progressValue(isBusy: draft.isSubmitting))
                .accessibilityHint("Saves the text as a new reminder")
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            }
            .padding(.leading, 14)
            .padding(.trailing, 5)
            .padding(.vertical, 7)
            .background {
                composerFieldBackground
            }
            .accessibilityElement(children: .contain)
        }
        .padding(.horizontal, 16)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .background(alignment: .top) {
            LinearGradient(
                colors: [Color(.systemBackground).opacity(0), Color(.systemBackground)],
                startPoint: .top,
                endPoint: .bottom
            )
            .frame(height: 36)
            .offset(y: -36)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        .background(Color(.systemBackground).allowsHitTesting(false))
        .accessibilityElement(children: .contain)
    }

    @ViewBuilder
    private var composerFieldBackground: some View {
        // Quiet, solid field with a hairline edge: reads the same in light
        // and dark and does not depend on what scrolls underneath it.
        let shape = RoundedRectangle(cornerRadius: 22, style: .continuous)
        shape
            .fill(Color(.secondarySystemBackground))
            .overlay {
                shape.strokeBorder(
                    colorSchemeContrast == .increased ? Color.primary
                        : (composerFocused ? Color(.tertiaryLabel) : Color(.separator)),
                    lineWidth: colorSchemeContrast == .increased || prefersSolidChrome ? 1 : 0.5
                )
            }
            .shadow(color: .black.opacity(composerFocused ? 0.06 : 0), radius: 12, y: 4)
    }

    private var addHitSize: CGFloat {
        max(44, min(44, addVisualSize) + 16)
    }

    private var atCapacity: Bool {
        ReminderBoardLimits.isAtCapacity(reminders.count)
    }

    private var canAdd: Bool {
        (!atCapacity || draft.canRetry(ownerID: auth.session?.user.id)) && !isReordering && !isDragging
            && !isAddingClipboard && draft.canSubmit
    }

    private var reorderDisabled: Bool {
        isReordering || isLoading || draft.isSubmitting || isAddingClipboard
            || reminders.contains { completingIDs.contains($0.id) }
    }

    private var showClipboardOffer: Bool {
        ClipboardOfferPolicy.shouldShow(
            snapshot: clipboardSnapshot,
            lastHandledChangeCount: clipboardLastHandledChangeCount,
            isActive: scenePhase == .active,
            isSessionReady: auth.isSharedSessionReady,
            hasLoaded: hasSuccessfulBoardLoad,
            isLoading: isLoading,
            hasError: error != nil,
            isAtCapacity: atCapacity,
            isBusy: draft.isSubmitting || isAddingClipboard || isReordering || isDragging || showAccount
        )
    }

    private func updateClipboardSnapshot() {
        guard scenePhase == .active, auth.isSharedSessionReady else {
            clipboardSnapshot = .init()
            return
        }
        // Only type metadata is inspected automatically. PasteButton delivers text.
        let pasteboard = UIPasteboard.general
        clipboardSnapshot = .init(hasStrings: pasteboard.hasStrings, changeCount: pasteboard.changeCount)
    }

    private func addFromClipboard(_ strings: [String], changeCount: Int) async {
        guard changeCount > clipboardLastHandledChangeCount else { return }
        // Consume this offer before any suspension, including blank/failed pastes.
        // Errors stay in the existing banner; they never cause an automatic retry.
        clipboardLastHandledChangeCount = changeCount
        updateClipboardSnapshot()
        guard clipboardSnapshot.changeCount == changeCount,
              scenePhase == .active, auth.isSharedSessionReady,
              hasSuccessfulBoardLoad, !isLoading, error == nil, !showAccount,
              !draft.isSubmitting, !isAddingClipboard, !isReordering, !isDragging,
              let userID = auth.session?.user.id,
              let value = ClipboardOfferPolicy.reminderText(from: strings) else { return }
        guard !atCapacity else {
            presentError(ReminderBoardLimits.postItHint)
            return
        }
        isAddingClipboard = true
        defer { isAddingClipboard = false }
        do {
            try await createReminder(value, userID: userID)
        } catch {
            presentError(error.localizedDescription)
        }
    }

    private func moveReminders(from offsets: IndexSet, to destination: Int) {
        guard !reorderDisabled else { return }
        let previousIDs = reminders.map(\.id)
        reminders.move(fromOffsets: offsets, toOffset: destination)
        let ids = reminders.map(\.id)
        guard ids != previousIDs else { return }
        isReordering = true
        boardRevision += 1
        error = nil
        Task {
            defer { isReordering = false }
            do {
                reminders = try await ReminderStore.shared.reorder(ids: ids)
                await ReminderBoardSync.apply(reminders, notify: false)
                hapticTick += 1
                UIAccessibility.post(notification: .announcement, argument: "Reminder order saved")
            } catch {
                reminders = await ReminderStore.shared.refreshOrCached()
                await ReminderBoardSync.apply(reminders, notify: false)
                presentError(error.localizedDescription)
            }
        }
    }

    private func replayDeferredBoardUpdate() async {
        while hasDeferredBoardUpdate && !isDragging && !isReordering {
            let revision = boardRevision
            let cached = await ReminderStore.shared.cached()
            // A new drag/save may have started while reading the actor's cache.
            guard !isDragging && !isReordering else { return }
            guard revision == boardRevision else { continue }
            if !reminders.isEmpty && cached.isEmpty && scenePhase == .active
                && auth.isSharedSessionReady && completingIDs.isEmpty {
                hapticTick += 1
            }
            reminders = cached
            hasDeferredBoardUpdate = false
        }
    }

    private func animateBoard(_ updates: () -> Void) {
        if !ReminderAccessibility.allowsAnimation(reduceMotion: reduceMotion) {
            updates()
        } else {
            withAnimation(.easeInOut(duration: 0.2), updates)
        }
    }

    private func presentError(_ message: String) {
        let isNewError = error != message
        error = message
        errorTick += 1
        if isNewError {
            UIAccessibility.post(notification: .announcement, argument: message)
        }
    }

    private func refresh() async {
        guard auth.isSharedSessionReady else { return }
        guard !isReordering && !isDragging else { return }
        // Unlike the initial-load spinner, this covers every refresh and clears
        // on cancellation/early returns, including overlapping refreshes.
        activeRefreshCount += 1
        defer { activeRefreshCount -= 1 }
        let revision = boardRevision
        if !hasLoaded {
            isLoading = true
        } else if reminders.isEmpty && error != nil {
            isLoading = true
        }
        do {
            let refreshed = try await ReminderBoardSync.refreshForeground()
            guard revision == boardRevision, !isReordering, !isDragging else { return }
            if !reminders.isEmpty && refreshed.isEmpty && scenePhase == .active
                && auth.isSharedSessionReady && completingIDs.isEmpty {
                hapticTick += 1
            }
            reminders = refreshed
            error = nil
            hasSuccessfulBoardLoad = true
        } catch {
            guard !Task.isCancelled else { return }
            guard revision == boardRevision, !isReordering, !isDragging else { return }
            reminders = await ReminderStore.shared.cached()
            presentError(error.localizedDescription)
        }
        isLoading = false
        hasLoaded = true
    }

    private func addReminder() async {
        if atCapacity && !draft.canRetry(ownerID: auth.session?.user.id) {
            presentError(ReminderBoardLimits.postItHint)
            return
        }
        guard canAdd, let userID = auth.session?.user.id else { return }
        guard let submission = draft.beginSubmission(ownerID: userID) else { return }
        do {
            try await createReminder(
                submission.text, userID: submission.ownerID,
                id: submission.id, reconcile: submission.isRetry
            )
            guard auth.session?.user.id == userID else { return }
            composerFocused = true
            draft.finishSubmission(id: submission.id, succeeded: true)
        } catch {
            guard auth.session?.user.id == userID else { return }
            draft.finishSubmission(id: submission.id, succeeded: false)
            presentError(error.localizedDescription)
        }
    }

    private func createReminder(
        _ value: String, userID: UUID, id: UUID = UUID(), reconcile: Bool = false
    ) async throws {
        let updated = try await ReminderStore.shared.createAcknowledged(
            text: value, userID: userID, id: id, reconcile: reconcile
        ).board
        guard auth.session?.user.id == userID else { return }
        BoardDiscoveryNudge.recordSuccessfulAddition()
        error = nil
        animateBoard { reminders = updated }
        await ReminderBoardSync.apply(reminders, notify: false)
        hapticTick += 1
        UIAccessibility.post(notification: .announcement, argument: "Reminder added")
    }

    private func markDone(_ reminder: Reminder) async {
        guard !isReordering, !isDragging, !completingIDs.contains(reminder.id) else { return }
        completingIDs.insert(reminder.id)
        defer { completingIDs.remove(reminder.id) }
        do {
            let updated = try await ReminderStore.shared.markDone(id: reminder.id)
            error = nil
            animateBoard { reminders = updated }
            await ReminderBoardSync.apply(reminders, notify: false)
            hapticTick += 1
            UIAccessibility.post(
                notification: .announcement,
                argument: ReminderAccessibility.completionAnnouncement(
                    text: reminder.text, boardIsEmpty: !updated.contains { !$0.isDone }
                )
            )
        } catch {
            presentError(error.localizedDescription)
        }
    }
}

struct BoardErrorBanner: View {
    let message: String
    let onDismiss: () -> Void
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var colorSchemeContrast

    var body: some View {
        HStack(alignment: .center, spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(.primary)
                .symbolRenderingMode(.hierarchical)
                .accessibilityHidden(true)
            Text(message)
                .font(.footnote)
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onDismiss) {
                Image(systemName: "xmark.circle.fill")
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss error")
        }
        .padding(.leading, 16)
        .padding(.trailing, 4)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background {
            if ReminderAccessibility.usesSolidBackground(
                reduceTransparency: reduceTransparency, increasedContrast: colorSchemeContrast == .increased
            ) {
                Color(.secondarySystemGroupedBackground)
            } else {
                Rectangle().fill(.regularMaterial)
            }
        }
        .overlay(alignment: .bottom) {
            Divider()
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

private struct BoardScrollEdge: ViewModifier {
    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.scrollEdgeEffectStyle(.soft, for: .bottom)
        } else {
            content
        }
    }
}

private struct ReminderRow: View {
    @Environment(\.colorSchemeContrast) private var contrast
    let reminder: Reminder
    let isCompleting: Bool
    let onComplete: () -> Void

    var body: some View {
        Button(action: onComplete) {
            Label {
                Text(reminder.text)
                    .font(.body)
                    .kerning(-0.1)
                    .foregroundStyle(isCompleting ? .secondary : .primary)
                    .strikethrough(isCompleting)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
            } icon: {
                Image(systemName: ReminderAccessibility.completionSymbol(isCompleting: isCompleting))
                    .font(.title3.weight(contrast == .increased ? .semibold : .light))
                    .foregroundStyle(contrast == .increased ? Color.primary
                        : (isCompleting ? Color.accentColor : Color(.tertiaryLabel)))
                    .frame(minWidth: 44, minHeight: 44, alignment: .center)
                    .contentShape(Rectangle())
            }
        }
        .buttonStyle(.plain)
        .disabled(isCompleting)
        .opacity(isCompleting && contrast != .increased ? 0.55 : 1)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(reminder.text)
        .accessibilityInputLabels([reminder.text])
        .accessibilityValue(ReminderAccessibility.completionValue(isCompleting: isCompleting))
        .accessibilityHint("Marks this reminder complete")
        .accessibilityAddTraits(.isButton)
    }
}

private struct BoardNavigationSubtitle: ViewModifier {
    let text: String

    func body(content: Content) -> some View {
        if #available(iOS 26.0, *) {
            content.navigationSubtitle(text)
        } else {
            content
        }
    }
}
