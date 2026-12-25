"""Check AuthManager wiring for the Apple login-context restoration regression."""
from pathlib import Path
import unittest

from test_ios_completion_busy import member

ROOT = Path(__file__).resolve().parents[2]


class AppleContextRestoreTests(unittest.TestCase):
    def test_lifecycle_retry_precedes_credential_check(self):
        source = (ROOT / "ios/App/AuthManager.swift").read_text()
        observer = member(source, "NotificationCenter.default.publisher(for: name)")
        self.assertIn("UIApplication.protectedDataDidBecomeAvailableNotification", source)
        self.assertLess(observer.index("waitForRestoration()"), observer.index("retryRestorationIfNeeded()"))
        self.assertLess(observer.index("retryRestorationIfNeeded()"), observer.index("checkAppleCredential()"))
        retry = member(source, "private func retryRestorationIfNeeded()")
        self.assertIn("await authSessionGate.withLock", retry)
        self.assertIn("guard needsRestorationRetry, session == nil", retry)
        self.assertLess(retry.index("await client.restoreSession()"), retry.index("session = restored"))

    def test_missing_session_does_not_discard_context_and_signout_cancels_retry(self):
        source = (ROOT / "ios/App/AuthManager.swift").read_text()
        cleanup = member(source, "clearPublishedSession:")
        self.assertLess(cleanup.index("needsRestorationRetry = false"), cleanup.index("loginContext.clear()"))
        self.assertLess(cleanup.index("loginContext.clear()"), cleanup.index("session = nil"))
        event = member(source, "if event == .signedOut && current == nil")
        self.assertIn("needsRestorationRetry = false", event)
        self.assertIn("loginContext.clear()", event)
        reconciliation = member((ROOT / "ios/App/AppleCredentialMonitor.swift").read_text(),
                                "func reconcile(accessToken: String?)")
        self.assertLess(reconciliation.index("guard let accessToken"), reconciliation.index("loadIfUnread()"))
        self.assertIn("if case .pending(nil) = state { persistIfPending() }", reconciliation)


if __name__ == "__main__":
    unittest.main()
