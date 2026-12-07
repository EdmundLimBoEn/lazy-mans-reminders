#!/usr/bin/env bash
# Build Notepad for Mac (NotepadMac) as a universal app and wrap it in a DMG.
#
# Local / PR use (ad-hoc signed, not notarized):
#   scripts/mac-release.sh
#
# Release use (what .github/workflows/mac-dmg.yml does):
#   VERSION=1.0.2 BUILD_NUMBER=7 \
#   SIGN_IDENTITY="Developer ID Application: <name> (DUU8J39BA7)" KEYCHAIN=/path/to.keychain-db \
#   NOTARIZE=1 ASC_KEY_PATH=/path/AuthKey_XXXX.p8 ASC_KEY_ID=XXXX ASC_ISSUER_ID=<uuid> \
#   scripts/mac-release.sh
#
# Direct distribution has no provisioning profile, so Sign in with Apple (a
# restricted entitlement) is compiled out (DIRECT_DISTRIBUTION) and signed
# without it. Google, email code and password sign-in stay.
# With NOTARIZE=1 the app is notarized and stapled, then the DMG is built,
# signed, notarized and stapled. Any missing input or rejected submission exits
# non-zero: nothing unsigned is produced on the release path.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
version="${VERSION:-$(sed -n 's/^ *MARKETING_VERSION: *"\{0,1\}\([0-9.]*\)"\{0,1\} *$/\1/p' "${root}/ios/project.yml" | head -1)}"
build_number="${BUILD_NUMBER:-1}"
identity="${SIGN_IDENTITY:--}"
notarize="${NOTARIZE:-0}"
out_dir="${OUT_DIR:-${root}/dist}"
keychain="${KEYCHAIN:-}"
entitlements="${root}/ios/Mac/NotepadMacDirect.entitlements"

fail() {
  echo "::error::$*" >&2
  exit 1
}

[ -n "${version}" ] || fail "Could not determine the version. Set VERSION."
if [ "${notarize}" = "1" ]; then
  [ "${identity}" != "-" ] || fail "NOTARIZE=1 needs SIGN_IDENTITY set to a Developer ID Application identity."
  for name in ASC_KEY_PATH ASC_KEY_ID ASC_ISSUER_ID; do
    [ -n "${!name:-}" ] || fail "NOTARIZE=1 needs ${name}."
  done
  [ -f "${ASC_KEY_PATH}" ] || fail "ASC_KEY_PATH does not point at a file."
fi

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

sign() {
  local args=(--force --sign "${identity}")
  if [ "${identity}" = "-" ]; then
    args+=(--timestamp=none)
  else
    args+=(--timestamp)
  fi
  if [ -n "${keychain}" ]; then
    args+=(--keychain "${keychain}")
  fi
  codesign "${args[@]}" "$@"
}

notary_submit() {
  local file="$1" result id status
  echo "Submitting $(basename "${file}") to the notary service..."
  result="$(xcrun notarytool submit "${file}" \
    --key "${ASC_KEY_PATH}" --key-id "${ASC_KEY_ID}" --issuer "${ASC_ISSUER_ID}" \
    --wait --timeout 30m --output-format json)" || true
  id="$(printf '%s' "${result}" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("id", ""))
except Exception: print("")')"
  status="$(printf '%s' "${result}" | python3 -c 'import json,sys
try: print(json.load(sys.stdin).get("status", ""))
except Exception: print("")')"
  echo "notarytool: file=$(basename "${file}") id=${id:-none} status=${status:-unknown}"
  if [ "${status}" != "Accepted" ]; then
    if [ -n "${id}" ]; then
      xcrun notarytool log "${id}" \
        --key "${ASC_KEY_PATH}" --key-id "${ASC_KEY_ID}" --issuer "${ASC_ISSUER_ID}" || true
    fi
    fail "Notarization of $(basename "${file}") was not accepted (status: ${status:-unknown})."
  fi
}

echo "Building Notepad for Mac ${version} (${build_number}), universal..."
(
  cd "${root}/ios"
  [ -f Config.xcconfig ] || cp Config.example.xcconfig Config.xcconfig
  xcodegen generate --spec project.yml
  xcodebuild -project LazyMansReminders.xcodeproj -scheme NotepadMac -configuration Release \
    -destination 'generic/platform=macOS' -derivedDataPath "${work}/derived" \
    ARCHS="arm64 x86_64" ONLY_ACTIVE_ARCH=NO CODE_SIGNING_ALLOWED=NO \
    MARKETING_VERSION="${version}" CURRENT_PROJECT_VERSION="${build_number}" \
    SWIFT_ACTIVE_COMPILATION_CONDITIONS='$(inherited) DIRECT_DISTRIBUTION' \
    build
)
built="${work}/derived/Build/Products/Release/NotepadMac.app"
[ -d "${built}" ] || fail "Release build did not produce NotepadMac.app."
lipo -archs "${built}/Contents/MacOS/NotepadMac"

app="${work}/Notepad.app"
ditto "${built}" "${app}"
plutil -lint "${app}/Contents/Info.plist"
xattr -cr "${app}"

# Sign nested code first (Swift packages may embed frameworks), then the app.
while IFS= read -r nested; do
  sign --options runtime "${nested}"
done < <(find "${app}/Contents" \( -name '*.framework' -o -name '*.dylib' -o -name '*.xpc' \) -prune 2>/dev/null)
sign --options runtime --entitlements "${entitlements}" "${app}"
codesign --verify --strict --deep --verbose=2 "${app}"
codesign --display --verbose=2 "${app}" 2>&1 | grep -E '^(Identifier|Authority|TeamIdentifier|Timestamp|Runtime Version|CodeDirectory)' || true
if codesign -d --entitlements - "${app}" 2>/dev/null | grep -q 'applesignin'; then
  fail "The direct-distribution app must not carry the Sign in with Apple entitlement."
fi

if [ "${notarize}" = "1" ]; then
  ditto -c -k --keepParent "${app}" "${work}/Notepad.zip"
  notary_submit "${work}/Notepad.zip"
  xcrun stapler staple "${app}"
  xcrun stapler validate "${app}"
  spctl --assess --type execute -vv "${app}"
fi

mkdir -p "${out_dir}"
name="Notepad-${version}"
volume="Notepad ${version}"
if [ "${notarize}" != "1" ]; then
  name+="-unnotarized"
  volume+=" (Unnotarized)"
fi
dmg="${out_dir}/${name}.dmg"
staging="${work}/dmg"
mkdir -p "${staging}"
ditto "${app}" "${staging}/Notepad.app"
ln -s /Applications "${staging}/Applications"
rm -f "${dmg}"
hdiutil create -volname "${volume}" -srcfolder "${staging}" \
  -fs HFS+ -format UDZO -ov "${dmg}"

if [ "${identity}" != "-" ]; then
  sign "${dmg}"
  codesign --verify --strict --verbose=2 "${dmg}"
fi

if [ "${notarize}" = "1" ]; then
  notary_submit "${dmg}"
  xcrun stapler staple "${dmg}"
  xcrun stapler validate "${dmg}"
  spctl --assess --type open --context context:primary-signature -vv "${dmg}"
fi

(cd "${out_dir}" && shasum -a 256 "$(basename "${dmg}")" > "$(basename "${dmg}").sha256")
echo "DMG_PATH=${dmg}"
if [ -n "${GITHUB_ENV:-}" ]; then
  printf 'DMG_PATH=%s\nDMG_NAME=%s\n' "${dmg}" "${name}" >> "${GITHUB_ENV}"
fi
