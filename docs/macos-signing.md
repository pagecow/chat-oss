# macOS Signing & Notarization

To distribute ChatOSS for macOS so Gatekeeper does **not** warn "this is an
unsecure app" / "unidentified developer," the `.app` bundle must be:

1. **Signed** with a **Developer ID Application** certificate, and
2. **Notarized** by Apple's notary service, then
3. **Stapled** with the notarization ticket.

## Current setup

`src-tauri/tauri.conf.json` uses:

```json
"macOS": {
  "signingIdentity": "Developer ID Application: Native Notify, INC (Q66FQ33N96)"
}
```

This is a **Developer ID Application** identity (valid for distribution).
Do **not** use an "Apple Development" identity for release builds — those only
run on your own Mac and still trigger Gatekeeper warnings for other users.

## Build command (release, signed + notarized)

Tauri v2 reads notarization credentials from the environment at build time.
Export them in your shell before building (do **not** commit secrets):

```bash
export APPLE_SIGNING_IDENTITY="Developer ID Application: Native Notify, INC (Q66FQ33N96)"
export APPLE_ID="your-apple-id@example.com"
export APPLE_PASSWORD="xxxx-xxxx-xxxx-xxxx"   # app-specific password (see below)
export APPLE_TEAM_ID="Q66FQ33N96"

# Build a signed, notarized, stapled .app + .dmg
npm run tauri build
```

### Getting an app-specific password

1. Sign in at https://appleid.apple.com
2. Go to **Sign-In and Security → App-Specific Passwords**
3. Generate one labeled "notarize" and copy it into `APPLE_PASSWORD`.

## Verifying the result

```bash
# Check signature + notarization ticket
spctl -a -vv -t exec ./src-tauri/target/release/bundle/macos/ChatOSS.app
codesign --verify --deep --strict --verbose=2 ./src-tauri/target/release/bundle/macos/ChatOSS.app

# Confirm the notarization ticket is stapled
xcrun stapler validate ./src-tauri/target/release/bundle/macos/ChatOSS.app
```

`spctl` should report `source=Notarized Developer ID` and `accepted`.
```