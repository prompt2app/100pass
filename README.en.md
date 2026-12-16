# 100Pass (百密)

[中文](README.md) · **English** · [日本語](README.ja.md)

**A free, open-source alternative to 1Password**: a locally encrypted password manager. One master password protects all your accounts.

- **Desktop app** (macOS / Windows): save passwords, search, generate strong passwords, two-step verification codes, password checks, import/export
- **Browser extension** (Chrome / Edge): auto-fill on web pages, prompts to save after you log in
- **Local encryption**: keys are derived from your master password and an account key (Argon2id + HKDF); each entry is encrypted separately with XChaCha20-Poly1305. Plaintext exists only in memory while the vault is unlocked

> Current version 0.1.21 (browser extension 0.1.15) has not yet undergone a third-party security audit. Multi-device sync is still in development.

> ✨ This project was generated online with **[Prompt2App](https://prompt2app.dev)**: describe the software you want in one sentence, and AI writes the complete project and packages it. Want similar software? [Generate one from a sentence →](https://prompt2app.dev/create)

<!-- guide:start -->
## How to use

### One master password for all your accounts
**Remember one master password, and that's enough.** `⌘F` `⌘N` `Favorites`

![One master password for all your accounts](screenshots/100pass-main.png)

Accounts, bank cards, identity info and secure notes are all stored here, with favorites, tags and full-text search. Verification codes refresh automatically, so just copy and use.

1. On Mac, download the dmg and drag 100Pass into "Applications"; on Windows, download setup.exe and run it
2. Open 100Pass, set a master password, and keep the "Emergency kit" safe, since you'll need it when you switch computers
3. Find entries by category or tag on the left, open one to see details, and click "Copy" to use it

### One-click fill in the browser
**One click, and your account and password are filled in.** `Browser extensions`

![One-click fill in the browser](screenshots/100pass-autofill.png)

Open a login page and click into the login box, and the accounts saved for this site pop up. Pick one and it's filled in. After you sign in, the extension offers to save or update the password.

1. Download the browser extension zip and double-click to unzip it into a folder
2. In Chrome, open chrome://extensions (in Edge, open edge://extensions), turn on "Developer mode", click "Load unpacked", and select the unzipped folder
3. Go back to 100Pass "Settings → Browser extension", click "Connect browser", and restart the browser

### Random strong password, one click
**No more thinking up passwords.** `Generate` `Use this password`

![Random strong password, one click](screenshots/100pass-generator.png)

When creating a new entry, a strong password is generated right away. You can adjust the length, choose uppercase, lowercase, digits and symbols, use word combinations, and exclude easily confused characters.

1. Click "+" at the top right to create a new entry
2. Next to the password field, click "Generate", and click "Regenerate" if you're not happy
3. When you're happy, click "Use this password", then save

### Password check
**Weak and reused passwords, found in one check.** `Password check`

![Password check](screenshots/100pass-audit.png)

Automatically finds weak passwords, reused passwords and insecure http URLs. The check runs only on your computer and uploads no data.

1. Under "Tools" on the left, click "Password check"
2. Open the problem entry and change to a strong password
3. Save changes, then come back and take a look

## More handy features

| Feature | How | Shortcut |
|---|---|---|
| Two-factor codes | Once you've saved your two-step verification key, a 6-digit code is shown and can be copied in one click. On bastion host and other second-verification pages, the extension fills it in automatically. | `Verification code` |
| Fingerprint unlock | Use Touch ID on Mac and Windows Hello on Windows. After entering the master password once, you can unlock with your fingerprint whenever it locks. | `Touch ID` `Windows Hello` |
| Bank card autofill | The extension recognizes the card number, expiry date and security code on checkout pages. Click the field and choose a card to fill it in. It only fills in, and never pays. | `Bank card` |
| Import from other apps | You can import passwords exported from Chrome, Edge, 1Password, Bitwarden, KeePassXC and Firefox, or your own list of accounts: a table in Excel, Word or PDF with a header row such as “Name, Username, Password, URL”, or text written as “Username: …” and “Password: …”. You see a preview before anything is imported. | `Import` |
| Manage tags | Hover over a tag in the sidebar and click “⋯” (or right-click it) to rename or delete it on every item at once. Renaming it to an existing tag merges the two. | `Rename` `Delete Tag` |
| Auto-lock | In Settings you can choose the auto-lock time, or "Never". Press ⌘L any time to lock manually. | `Lock` `⌘L` |
| Interface language and size | In Settings you can switch the interface language and adjust the interface size, and the shortcuts ⌘+, ⌘-, ⌘0 work too. | `⌘+` `⌘-` `⌘0` |
| Command line and AI assistants | Use the 100pass command in the terminal and scripts to read accounts and passwords, and AI assistants like Claude Code can read them on demand too. The first time, click "Allow" in the desktop app. | `100pass` |

## Keyboard shortcuts

| Action | Shortcut |
|---|---|
| Search | `⌘F` |
| New entry | `⌘N` |
| Lock | `⌘L` |
| Zoom interface in / out | `⌘+` / `⌘-` |
| Restore default size | `⌘0` |
| Quit (locks automatically on quit) | `⌘Q` |

<!-- guide:end -->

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
