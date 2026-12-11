# 100Pass (百密)

[中文](README.md) · **English** · [日本語](README.ja.md)

**A free, open-source alternative to 1Password**: a locally encrypted password manager. One master password protects all your accounts.

- **Desktop app** (macOS / Windows): save passwords, search, generate strong passwords, two-step verification codes, password checks, import/export
- **Browser extension** (Chrome / Edge): auto-fill on web pages, prompts to save after you log in
- **Local encryption**: keys are derived from your master password and an account key (Argon2id + HKDF); each entry is encrypted separately with XChaCha20-Poly1305. Plaintext exists only in memory while the vault is unlocked

> Current version 0.1.20 (browser extension 0.1.14) is a developer preview and has not yet undergone a third-party security audit. Multi-device sync is still in development.

> ✨ This project was generated online with **[Prompt2App](https://prompt2app.dev)**: describe the software you want in one sentence, and AI writes the complete project and packages it. Want similar software? [Generate one from a sentence →](https://prompt2app.dev/create)

## Architecture

```
Browser extension (WXT, MV3)
   │  Browser native messaging → pass100-native-host (forwards only, holds no keys)
   │  Local channel (macOS: Unix socket accessible only to the current user; Windows: named pipe)
Desktop app (Tauri 2 + React)
   └─ vault-core (Rust): keys, encryption/decryption, local SQLite database (stores ciphertext only)
```

| Directory | Description |
|-----------|-------------|
| `crates/vault-core` | Core: account keys, key derivation, encryption, local database, generator, TOTP, password checks, import |
| `crates/native-host` | Browser native messaging host; forwards extension requests to the desktop app |
| `apps/desktop` | Desktop app (Tauri 2) |
| `apps/extension` | Browser extension (WXT) |

## Security highlights

- Neither your master password nor your account key ever leaves your computer. The account key is stored in the system keychain and printed on your emergency kit.
- The extension cannot read passwords from the entry list. The desktop app hands a single entry to the extension for filling only when the entry's URL matches the current web page.
- Cards are not tied to a URL (any shop can take them): only after you click Fill does the desktop app hand the card to the frames on the page that show card fields. It fills, it never pays.
- Filling happens only when you actually click. The extension UI is placed in a closed Shadow DOM.
- Copied passwords are automatically cleared from the clipboard after 30 seconds. The vault locks automatically when idle.

## Development

Requires Rust (stable), Node 22+, and pnpm.

```bash
cargo test -p vault-core                 # core tests
node scripts/build-sidecar.mjs --debug   # build the browser connection helper

cd apps/desktop && pnpm install && pnpm tauri dev      # run the desktop app
cd apps/extension && pnpm install && pnpm build        # build the extension → .output/chrome-mv3
```

In Chrome / Edge, open `chrome://extensions`, turn on Developer mode, click "Load unpacked", and select `apps/extension/.output/chrome-mv3`. Then in the desktop app, go to Settings → Browser extension, click "Connect browser", and restart the browser.

Packaging: `cd apps/desktop && pnpm tauri build` (produces .app / .dmg on macOS, .exe / .msi on Windows). Pushing a `v*` tag makes GitHub Actions package all three platforms automatically.

## License

AGPL-3.0
