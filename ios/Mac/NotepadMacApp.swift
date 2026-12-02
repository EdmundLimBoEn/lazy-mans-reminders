import AppKit
import KeyboardShortcuts
import SwiftUI
#if DEBUG
import Darwin
#endif

@main
@MainActor
struct NotepadMacApp: App {
    @StateObject private var model: MacReminderModel
    @NSApplicationDelegateAdaptor(MacAppDelegate.self) private var delegate

    init() {
        let model = MacReminderModel()
        _model = StateObject(wrappedValue: model)
        MacAppDelegate.coordinator = MacAppCoordinator(model: model)
    }

    var body: some Scene {
        MenuBarExtra {
            MacReminderView(model: model) { MacAppDelegate.coordinator?.showSettings() }
        } label: {
            MacMenuBarLabel(model: model)
        }
        .menuBarExtraStyle(.window)
    }
}

/// The menu bar icon with the number of reminders on the board beside it.
struct MacMenuBarLabel: View {
    @ObservedObject var model: MacReminderModel

    var body: some View {
        if let count = model.menuBarCount {
            // Stand-in accessibility text for Edmund to rewrite.
            HStack(spacing: 4) {
                Image(systemName: "note.text")
                Text("\(count)")
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel("Notepad, \(count) \(count == 1 ? "reminder" : "reminders")")
        } else {
            Image(systemName: "note.text")
                .accessibilityLabel("Notepad")
        }
    }
}

/// Owns the global shortcut, the quick-add panel and the settings window.
@MainActor
final class MacAppCoordinator {
    private let model: MacReminderModel
    private let quickAdd: MacQuickAddController
    private let settings = MacSettingsWindowController()

    init(model: MacReminderModel) {
        self.model = model
        quickAdd = MacQuickAddController(model: model)
    }

    func start() {
        quickAdd.installHotKey()
        // Load the board at launch and keep it current, so the menu bar count is right
        // before the popover is ever opened.
        Task { await model.refresh() }
        model.startLiveRefresh()
        NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
        ) { [model] _ in
            Task { @MainActor in await model.refresh(performMaintenance: false) }
        }
        if MacShortcutSetup.needsFirstRun(shortcut: KeyboardShortcuts.getShortcut(for: .quickAdd)) {
            settings.show(isFirstRun: true)
        }
    }

    func showSettings() {
        settings.show(isFirstRun: false)
    }

    func handle(urls: [URL]) {
        for url in urls { Task { await model.handle(url: url) } }
    }
}

@MainActor
final class MacAppDelegate: NSObject, NSApplicationDelegate {
    static var coordinator: MacAppCoordinator?

    func application(_ application: NSApplication, open urls: [URL]) {
        Self.coordinator?.handle(urls: urls)
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
#if DEBUG
        let arguments = ProcessInfo.processInfo.arguments
        if arguments.contains("-demo") {
            runSnapshots(arguments)
            return
        }
#endif
        // Unit tests host the app; they must not open windows or grab hotkeys.
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil { return }
        Self.coordinator?.start()
    }

#if DEBUG
    private func runSnapshots(_ arguments: [String]) {
        guard let index = arguments.firstIndex(of: "-snapshot") else { return }
        guard arguments.indices.contains(index + 1),
              arguments[index + 1].hasPrefix("/"),
              arguments[index + 1].lowercased().hasSuffix(".png") else {
            NSLog("Snapshot requires an absolute PNG path after -snapshot")
            exit(EXIT_FAILURE)
        }

        let destination = URL(fileURLWithPath: arguments[index + 1])
        let stem = destination.deletingPathExtension().path
        Task {
            do {
                try await renderSnapshot(.board, scheme: .light, destination: destination)
                try await renderSnapshot(.board, scheme: .dark, destination: URL(fileURLWithPath: stem + "-dark.png"))
                try await renderSnapshot(.signedOut, scheme: .light, destination: URL(fileURLWithPath: stem + "-signed-out.png"))
                try await renderSnapshot(.full, scheme: .light, destination: URL(fileURLWithPath: stem + "-full.png"))
                try await renderQuickAdd(scheme: .light, destination: URL(fileURLWithPath: stem + "-quick-add.png"))
                try await renderQuickAdd(scheme: .dark, destination: URL(fileURLWithPath: stem + "-quick-add-dark.png"))
                try await renderShortcutSetup(destination: URL(fileURLWithPath: stem + "-shortcut-setup.png"))
                NSApplication.shared.terminate(nil)
            } catch {
                NSLog("Snapshot failed: %@", error.localizedDescription)
                exit(EXIT_FAILURE)
            }
        }
    }

    private func renderSnapshot(
        _ state: MacDemoBoard.State, scheme: ColorScheme, destination: URL
    ) async throws {
        let model = MacReminderModel(demo: state)
        try await render(
            MacReminderView(model: model) {}, size: NSSize(width: 380, height: 420),
            scheme: scheme, destination: destination
        )
    }

    private func renderQuickAdd(scheme: ColorScheme, destination: URL) async throws {
        let model = MacReminderModel(demo: .board)
        let viewModel = MacQuickAddViewModel(model: model) {}
        viewModel.draft = "Call the dentist about Thursday"
        try await render(
            MacQuickAddView(viewModel: viewModel).padding(24),
            size: NSSize(width: 528, height: 130), scheme: scheme, destination: destination
        )
    }

    private func renderShortcutSetup(destination: URL) async throws {
        try await render(
            MacShortcutSettingsView(isFirstRun: true) {},
            size: NSSize(width: 400, height: 220), scheme: .light, destination: destination
        )
    }

    private func render<Content: View>(
        _ view: Content, size: NSSize, scheme: ColorScheme, destination: URL
    ) async throws {
        let content = view
            .frame(width: size.width, height: size.height)
            .background(Color(nsColor: .windowBackgroundColor))
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .environment(\.colorScheme, scheme)
        let hostingView = NSHostingView(rootView: content)
        let appearance = NSAppearance(named: scheme == .light ? .aqua : .darkAqua)!
        hostingView.appearance = appearance
        let window = NSWindow(
            contentRect: NSRect(x: -10000, y: 0, width: size.width, height: size.height),
            styleMask: .borderless, backing: .buffered, defer: false
        )
        window.isReleasedWhenClosed = false
        window.appearance = appearance
        window.contentView = hostingView
        window.orderFrontRegardless()
        defer { window.close() }

        // Give SwiftUI time to lay out rows and native controls.
        try await Task.sleep(for: .seconds(1))
        var png: Data?
        appearance.performAsCurrentDrawingAppearance {
            hostingView.layoutSubtreeIfNeeded()
            hostingView.displayIfNeeded()
            let bounds = hostingView.bounds
            // Export at 2x even on a 1x runner display.
            guard let bitmap = NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: Int(bounds.width * 2), pixelsHigh: Int(bounds.height * 2),
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true,
                isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0
            ) else { return }
            bitmap.size = bounds.size
            hostingView.cacheDisplay(in: bounds, to: bitmap)
            png = bitmap.representation(using: .png, properties: [:])
        }
        guard let png else {
            throw CocoaError(.fileWriteUnknown, userInfo: [NSURLErrorKey: destination])
        }
        try png.write(to: destination, options: .atomic)
    }
#endif
}
