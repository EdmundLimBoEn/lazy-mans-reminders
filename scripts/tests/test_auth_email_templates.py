from __future__ import annotations

import re
import sys
import tomllib
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))

import auth_email_templates as emails  # noqa: E402


class SignInEmailTemplateTests(unittest.TestCase):
    def setUp(self) -> None:
        self.templates = emails.load_templates()

    def test_both_sign_in_templates_are_configured(self) -> None:
        self.assertEqual(set(self.templates), {"magic_link", "confirmation"})

    def test_email_shows_the_code_and_a_link(self) -> None:
        for name, (_, body) in self.templates.items():
            with self.subTest(name):
                self.assertIn("{{ .Token }}", body)
                self.assertIn('href="{{ .ConfirmationURL }}"', body)
                html = emails.render(body)
                self.assertIn(emails.SAMPLE["Token"], html)
                self.assertIn("Open Notepad", html)
                self.assertNotRegex(html, r"\{\{")

    def test_code_comes_before_the_link(self) -> None:
        body = self.templates["magic_link"][1]
        self.assertLess(body.index("{{ .Token }}"), body.index("{{ .ConfirmationURL }}"))

    def test_brand_is_notepad_not_lmr(self) -> None:
        for name, (subject, body) in self.templates.items():
            with self.subTest(name):
                text = f"{subject}\n{body}"
                self.assertIn("Notepad", subject)
                self.assertNotRegex(text, r"(?i)lazy|\blmr\b|reminders")
                self.assertNotRegex(text, r"(?i)sillyapps|edmundlim\.systems|pages\.dev")

    def test_site_url_is_the_canonical_notepad_host(self) -> None:
        config = tomllib.loads(emails.CONFIG.read_text())
        self.assertEqual(config["auth"]["site_url"], "https://app.notepads.dev")
        self.assertIn("https://app.notepads.dev/auth/ios", config["auth"]["additional_redirect_urls"])

    def test_no_red_or_orange_colors(self) -> None:
        for name, (_, body) in self.templates.items():
            for color in re.findall(r"#([0-9a-fA-F]{6})\b", body):
                red, green, blue = (int(color[i : i + 2], 16) for i in (0, 2, 4))
                warm = red > 150 and red > green + 50 and red > blue + 50
                self.assertFalse(warm, f"{name} uses warm color #{color}")

    def test_push_payload_only_touches_sign_in_email_unless_site_url_requested(self) -> None:
        self.assertNotIn("site_url", emails.payload())
        self.assertEqual(emails.payload(True)["site_url"], "https://app.notepads.dev")
        keys = set(emails.payload())
        self.assertEqual(
            keys,
            {
                "mailer_subjects_magic_link",
                "mailer_templates_magic_link_content",
                "mailer_subjects_confirmation",
                "mailer_templates_confirmation_content",
            },
        )

    def test_link_stays_the_standard_confirmation_url_for_existing_clients(self) -> None:
        # iOS and web pass their own redirectTo; the link must keep going through GoTrue's verify URL.
        for name, (_, body) in self.templates.items():
            self.assertEqual(body.count("{{ .ConfirmationURL }}"), 1, name)
            self.assertNotIn("{{ .RedirectTo }}", body)
            self.assertNotIn("{{ .SiteURL }}", body)
        ios = (ROOT / "ios/App/AuthManager.swift").read_text()
        self.assertIn("redirectTo: magicLinkRedirectURL", ios)
        web = (ROOT / "web/src/App.tsx").read_text()
        self.assertIn("emailRedirectTo: authCallbackUrl()", web)

    def test_mac_app_asks_for_the_handoff_page(self) -> None:
        model = (ROOT / "ios/Mac/MacReminderModel.swift").read_text()
        auth = (ROOT / "ios/Mac/MacWebAuthentication.swift").read_text()
        self.assertIn("redirectTo: MacWebAuthentication.emailLinkURL", model)
        self.assertIn('emailLinkURL = URL(string: "https://app.notepads.dev/auth/ios")', auth)
        delegate = (ROOT / "ios/Mac/NotepadMacApp.swift").read_text()
        self.assertIn("open urls: [URL]", delegate)


if __name__ == "__main__":
    unittest.main()
