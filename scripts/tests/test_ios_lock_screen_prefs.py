"""Verify restore and view sync use the same gated preferences writer."""
from pathlib import Path
import unittest

from test_ios_completion_busy import member

ROOT = Path(__file__).resolve().parents[2]


class LockScreenPrefsTests(unittest.TestCase):
    def test_restore_and_view_share_coalesced_writer(self):
        auth = (ROOT / "ios/App/AuthManager.swift").read_text()
        view = (ROOT / "ios/App/ContentView.swift").read_text()
        self.assertIn("await shareSession()", member(auth, "init()"))
        self.assertIn("await syncLockScreenPrefsWhileLocked()", member(auth, "private func shareSession("))
        self.assertIn("await auth.syncLockScreenPrefs()", view)
        self.assertIn("await authSessionGate.withLock { await syncLockScreenPrefsWhileLocked() }", auth)
        writer = member(auth, "private func syncLockScreenPrefsWhileLocked()")
        self.assertIn("await authSessionGate.syncLockScreenPrefs(prefs)", writer)
        self.assertIn('.upsert(prefs, onConflict: "user_id")', writer)
