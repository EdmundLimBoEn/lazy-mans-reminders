import AppKit
import KeyboardShortcuts
import SwiftUI

extension KeyboardShortcuts.Name {
    /// No preset: the person using the app picks the shortcut on first start.
    static let quickAdd = KeyboardShortcuts.Name("quickAdd")
}

/// What the global shortcut should do for the current account state.
enum MacQuickAddRoute: Equatable {
    case showPanel
    case openMenuBar

    static func decide(isSignedIn: Bool, hasBoard: Bool) -> MacQuickAddRoute {
        isSignedIn && hasBoard ? .showPanel : .openMenuBar
    }
}

/// Drives the single-line panel: Return adds, Esc cancels.
@MainActor
final class MacQuickAddViewModel: ObservableObject {
    @Published var draft = ""
    @Published private(set) var errorText: String?
    @Published private(set) var isSaving = false

    private let model: MacReminderModel
    private let dismiss: () -> Void

    init(model: MacReminderModel, dismiss: @escaping () -> Void) {
        self.model = model
        self.dismiss = dismiss
    }

    var hintForFullBoard: String? { model.isFull ? ReminderBoardLimits.postItHint : nil }

    func submit() async {
        guard !isSaving else { return }
        isSaving = true
        defer { isSaving = false }
        errorText = nil
        let submitted = draft
        if await model.add(submitted) {
            draft = ""
            dismiss()
        } else {
            // The draft stays so nothing typed is lost.
            errorText = model.errorMessage ?? "Could not add reminder."
        }
    }

    func cancel() {
        draft = ""
        errorText = nil
        dismiss()
    }
}

struct MacQuickAddView: View {
    @ObservedObject var viewModel: MacQuickAddViewModel
    @FocusState private var focused: Bool
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 10) {
                Image(systemName: "note.text")
                    .font(.title3)
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                TextField("New reminder", text: $viewModel.draft)
                    .textFieldStyle(.plain)
                    .font(.title3)
                    .focused($focused)
                    .onSubmit { Task { await viewModel.submit() } }
                    .onExitCommand { viewModel.cancel() }
                    .disabled(viewModel.isSaving)
                    .accessibilityLabel("New reminder")
                    .accessibilityHint("Press Return to add it to your board. Press Escape to cancel.")
            }
            if let message = viewModel.errorText ?? viewModel.hintForFullBoard {
                Text(message)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            } else {
                Text("Return to add · Esc to cancel")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 14)
        .frame(width: 480, alignment: .leading)
        .background(Color(nsColor: .windowBackgroundColor))
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay {
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(Color.primary.opacity(colorScheme == .dark ? 0.18 : 0.12), lineWidth: 1)
        }
        .onAppear { focused = true }
    }
}

/// Borderless panel that takes keyboard input without activating the app.
final class MacQuickAddPanel: NSPanel {
    var onCancel: (() -> Void)?
    var onResign: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) { onCancel?() }

    override func resignKey() {
        super.resignKey()
        onResign?()
    }
}

@MainActor
final class MacQuickAddController {
    private let model: MacReminderModel
    private var panel: MacQuickAddPanel?

    init(model: MacReminderModel) {
        self.model = model
    }

    func installHotKey() {
        KeyboardShortcuts.onKeyUp(for: .quickAdd) { [weak self] in
            Task { @MainActor in await self?.trigger() }
        }
    }

    func trigger() async {
        if panel?.isVisible == true {
            hide()
            return
        }
        if !model.hasLoaded { await model.refresh() }
        switch MacQuickAddRoute.decide(isSignedIn: model.isSignedIn, hasBoard: model.hasBoard) {
        case .showPanel: show()
        case .openMenuBar: MacStatusItemOpener.open()
        }
    }

    private func show() {
        let viewModel = MacQuickAddViewModel(model: model) { [weak self] in self?.hide() }
        let host = NSHostingView(rootView: MacQuickAddView(viewModel: viewModel))
        let size = host.fittingSize
        let panel = MacQuickAddPanel(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered, defer: false
        )
        panel.isReleasedWhenClosed = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.level = .floating
        panel.hidesOnDeactivate = false
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        panel.contentView = host
        panel.onCancel = { [weak viewModel] in viewModel?.cancel() }
        panel.onResign = { [weak self] in self?.hide() }
        panel.setFrameOrigin(Self.origin(for: size))
        self.panel?.orderOut(nil)
        self.panel = panel
        panel.makeKeyAndOrderFront(nil)
    }

    private func hide() {
        let closing = panel
        panel = nil
        closing?.onResign = nil
        closing?.orderOut(nil)
    }

    /// Centered horizontally in the upper third of the screen under the pointer.
    static func origin(for size: NSSize) -> NSPoint {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first { $0.frame.contains(mouse) } ?? NSScreen.main
        let area = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        return NSPoint(
            x: area.midX - size.width / 2,
            y: area.minY + area.height * 0.66 - size.height / 2
        )
    }
}

/// Opens the menu bar popover so a signed-out person can sign in.
@MainActor
enum MacStatusItemOpener {
    @discardableResult
    static func open() -> Bool {
        NSApp.activate(ignoringOtherApps: true)
        for window in NSApp.windows where String(describing: type(of: window)).contains("StatusBar") {
            if let button = findButton(in: window.contentView) {
                button.performClick(nil)
                return true
            }
        }
        return false
    }

    private static func findButton(in view: NSView?) -> NSButton? {
        guard let view else { return nil }
        if let button = view as? NSButton { return button }
        for subview in view.subviews {
            if let found = findButton(in: subview) { return found }
        }
        return nil
    }
}
