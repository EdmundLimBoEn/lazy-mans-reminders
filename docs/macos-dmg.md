# Notepad for Mac: notarized DMG

Notepad for Mac ships outside the Mac App Store as a Developer ID signed, notarized and stapled DMG. It does not touch TestFlight or App Store Connect records.

- Workflow: [`.github/workflows/mac-dmg.yml`](../.github/workflows/mac-dmg.yml). It never runs on a push to `dev` or `main`.
- Script: [`scripts/mac-release.sh`](../scripts/mac-release.sh) (also runs locally with an ad-hoc signature).
- App: `Notepad.app` (target `NotepadMac`), macOS 14 or later, universal (arm64 and x86_64), hardened runtime, sandbox with outbound network.

## Sign in with Apple is left out of the DMG

`com.apple.developer.applesignin` is a restricted entitlement. A Developer ID app that carries it needs an embedded provisioning profile, and the DMG build has none. The DMG build compiles the Apple button out (`DIRECT_DISTRIBUTION`) and signs with [`NotepadMacDirect.entitlements`](../ios/Mac/NotepadMacDirect.entitlements). Google, email code and password sign-in remain. Adding Apple back needs a Developer ID provisioning profile for the shared bundle ID with Sign in with Apple enabled.

## Running it

- **Dry run, artifact only:** Actions, "Notepad for Mac DMG", Run workflow. Leave "publish" off. Optionally set the version to stamp (blank uses `MARKETING_VERSION` in `ios/project.yml`).
- **Signed test build:** Turn off "notarize" and leave "publish" off. The downloaded DMG is named `Notepad-<version>-unnotarized.dmg`, and its mounted volume says "Unnotarized".
- **Publish:** run it with "publish" on, or push a tag named `mac-v<version>`. Both attach the DMG and its `.sha256` to the GitHub Release `mac-v<version>`.
- Pull requests that touch the Mac app build an ad-hoc DMG only to prove packaging. They never see secrets.

## Repository secrets

| Secret | Status when written |
| --- | --- |
| `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY_B64` | Already set (shared with `ios-testflight.yml`). Notarization uses them. |
| `DEVELOPER_ID_CERTIFICATE_P12_BASE64`, `DEVELOPER_ID_CERTIFICATE_PASSWORD` | Must be added. The Developer ID Application certificate for team DUU8J39BA7, exported as a `.p12` with its private key. |

The release job fails at its first step if any secret is missing. It never produces an unsigned release build.

## Still needs a real Mac

Gatekeeper's first launch of the downloaded DMG, sign-in with each method in the sandboxed build, Keychain restore after relaunch, the global shortcut with Hyperkey, and VoiceOver.
