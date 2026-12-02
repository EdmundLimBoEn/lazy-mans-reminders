import AppKit
import KeyboardShortcuts
import SwiftUI

enum MacShortcutSetup {
    private static let seenKey = "quickAddSetupSeen"

    /// First start: nothing is preset, so ask once. Skipping counts as seen.
    static func needsFirstRun(
        shortcut: KeyboardShortcuts.Shortcut?, defaults: UserDefaults = .standard
    ) -> Bool {
        shortcut == nil && !defaults.bool(forKey: seenKey)
    }

    static func markSeen(defaults: UserDefaults = .standard) {
        defaults.set(true, forKey: seenKey)
    }
}

struct MacShortcutSettingsView: View {
    let isFirstRun: Bool
    let onFinish: () -> Void
    @State private var shortcut: KeyboardShortcuts.Shortcut? = KeyboardShortcuts.getShortcut(for: .quickAdd)

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(isFirstRun ? "Choose a quick add shortcut" : "Quick add shortcut")
                .font(.headline)
            Text("Press the keys you want. Works from any app. Your Hyperkey combinations are fine.")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Text("Shortcut")
                Spacer()
                KeyboardShortcuts.Recorder(for: .quickAdd) { shortcut = $0 }
            }
            Text(isFirstRun
                 ? "You can change this later in Settings."
                 : "Clear the field to turn the shortcut off.")
                .font(.footnote)
                .foregroundStyle(.secondary)
            HStack {
                Spacer()
                if isFirstRun && shortcut == nil {
                    Button("Skip for now", action: onFinish)
                }
                Button("Done", action: onFinish)
                    .keyboardShortcut(.defaultAction)
                    .disabled(isFirstRun && shortcut == nil)
            }
        }
        .padding(20)
        .frame(width: 400)
    }
}

@MainActor
final class MacSettingsWindowController {
    private var window: NSWindow?

    func show(isFirstRun: Bool) {
        window?.close()
        let finish: () -> Void = { [weak self] in
            MacShortcutSetup.markSeen()
            self?.window?.close()
        }
        let host = NSHostingController(rootView: MacShortcutSettingsView(isFirstRun: isFirstRun, onFinish: finish))
        let window = NSWindow(contentViewController: host)
        window.title = isFirstRun ? "Welcome to Notepad" : "Notepad Settings"
        window.styleMask = [.titled, .closable]
        window.isReleasedWhenClosed = false
        window.center()
        self.window = window
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }
}
