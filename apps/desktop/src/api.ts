import { invoke } from "@tauri-apps/api/core";
import { t } from "./i18n";

export type ItemKind = "login" | "note" | "card" | "identity";

export interface Field {
  name: string;
  value: string;
  secret: boolean;
}

export interface ItemData {
  kind: ItemKind;
  title: string;
  username: string;
  password: string;
  urls: string[];
  totp: string;
  notes: string;
  fields: Field[];
  tags: string[];
  favorite: boolean;
}

export interface Item {
  id: string;
  created_at: number;
  updated_at: number;
  trashed_at: number | null;
  password_changed_at: number | null;
  data: ItemData;
}

export interface ItemSummary {
  id: string;
  kind: ItemKind;
  title: string;
  subtitle: string;
  url: string | null;
  favorite: boolean;
  tags: string[];
  has_totp: boolean;
  updated_at: number;
  trashed_at: number | null;
  /** Card network from the number, for card items. */
  card_brand: string | null;
}

export interface Status {
  initialized: boolean;
  unlocked: boolean;
  email: string;
  account_id: string;
  has_account_key: boolean;
  auto_lock_minutes: number;
}

export interface ListFilter {
  query?: string;
  kind?: ItemKind | null;
  tag?: string | null;
  favorites?: boolean;
  trash?: boolean;
}

export interface PasswordOptions {
  length: number;
  lowercase: boolean;
  uppercase: boolean;
  digits: boolean;
  symbols: boolean;
  avoid_ambiguous: boolean;
  symbol_set: string;
  exclude: string;
}

export interface TotpCode {
  code: string;
  remaining: number;
  period: number;
}

export type Issue = "weak" | "reused" | "insecure_url";
export interface AuditReport {
  weak: number;
  reused: number;
  insecure_url: number;
  entries: { id: string; title: string; issues: Issue[] }[];
}

/** Source ids match the Rust `Source` enum; `null` means automatic detection. */
export type ImportSource =
  | "onepassword" | "chrome" | "edge" | "apple" | "firefox" | "bitwarden" | "lastpass" | "dashlane"
  | "keepass" | "protonpass" | "nordpass" | "enpass" | "keeper" | "roboform" | "other";

export type ConflictMode = "keep_both" | "update_password";

export interface ImportOptions {
  conflict: ConflictMode;
  tag: string | null;
}

export interface ImportRequest {
  path: string;
  source: ImportSource | null;
  options: ImportOptions;
}

export interface ImportPreview {
  source: ImportSource | null;
  source_label: string;
  total: number;
  by_kind: { login: number; note: number; card: number; identity: number };
  sample: { kind: ItemKind; title: string; username: string; url: string }[];
  to_create: number;
  to_update: number;
  skipped_duplicates: number;
  failed_rows: number;
  warnings: string[];
  warnings_total: number;
}

export interface ImportSummary {
  imported: number;
  updated: number;
  skipped_duplicates: number;
  failed_rows: number;
  warnings: string[];
  warnings_total: number;
}

export interface Settings {
  /** Idle minutes before locking; 0 = never. */
  auto_lock_minutes: number;
  lock_on_sleep: boolean;
  lock_on_close: boolean;
  /** Show website icons for logins. */
  show_site_icons: boolean;
  show_dock_icon: boolean;
  show_tray_icon: boolean;
  check_updates: boolean;
  /** "auto" (follow the system) | "zh" | "en" | "ja" */
  language: string;
}

export const api = {
  status: () => invoke<Status>("status"),
  createAccount: (email: string, password: string) => invoke<string>("create_account", { email, password }),
  unlock: (password: string, accountKey?: string) => invoke<number>("unlock", { password, accountKey: accountKey || null }),
  lock: () => invoke<void>("lock"),
  getSettings: () => invoke<Settings>("get_settings"),
  /** Language in use, with "auto" resolved: "zh" | "en" | "ja". */
  uiLanguage: () => invoke<string>("ui_language"),
  setSettings: (value: Settings) => invoke<void>("set_settings", { value }),
  /** Website icon for a login URL as a data: URL, or null. */
  siteIcon: (url: string) => invoke<string | null>("site_icon", { url }),
  list: (filter: ListFilter) => invoke<ItemSummary[]>("list_items", { filter }),
  get: (id: string) => invoke<Item>("get_item", { id }),
  create: (data: ItemData) => invoke<Item>("create_item", { data }),
  update: (id: string, data: ItemData) => invoke<Item>("update_item", { id, data }),
  trash: (id: string) => invoke<void>("trash_item", { id }),
  restore: (id: string) => invoke<void>("restore_item", { id }),
  purge: (id: string) => invoke<void>("purge_item", { id }),
  emptyTrash: () => invoke<number>("empty_trash"),
  history: (id: string) => invoke<Item[]>("item_history", { id }),
  tags: () => invoke<[string, number][]>("list_tags"),
  totp: (id: string) => invoke<TotpCode>("item_totp", { id }),
  generatePassword: (options: PasswordOptions) => invoke<string>("generate_password", { options }),
  generatePassphrase: (words: number, separator: string) => invoke<string>("generate_passphrase", { words, separator }),
  strength: (password: string) => invoke<[number, boolean]>("password_strength", { password }),
  audit: () => invoke<AuditReport>("run_audit"),
  copyField: (id: string, field: string) => invoke<void>("copy_field", { id, field }),
  copyText: (text: string) => invoke<void>("copy_text", { text }),
  importPreview: (request: ImportRequest) => invoke<ImportPreview>("import_preview", { request }),
  importCommit: (request: ImportRequest) => invoke<ImportSummary>("import_commit", { request }),
  exportBackup: (path: string, password: string) => invoke<number>("export_backup", { path, password }),
  restoreBackup: (path: string, password: string) => invoke<{ imported: number }>("restore_backup", { path, password }),
  changeMasterPassword: (old: string, next: string) => invoke<void>("change_master_password", { old, new: next }),
  revealAccountKey: (password: string) => invoke<string>("reveal_account_key", { password }),
  saveTextFile: (path: string, text: string) => invoke<void>("save_text_file", { path, text }),
  installBrowserIntegration: () => invoke<string[]>("install_browser_integration"),
  cliInstalled: () => invoke<string | null>("cli_installed"),
  installCli: () => invoke<string>("install_cli"),
  getUpdate: () => invoke<UpdateState>("get_update"),
  checkUpdate: () => invoke<UpdateState>("check_update"),
  autostartEnabled: () => invoke<boolean>("autostart_enabled"),
  setAutostart: (on: boolean) => invoke<void>("set_autostart", { on }),
};

export const emptyItem = (kind: ItemKind = "login"): ItemData => ({
  kind,
  title: "",
  username: "",
  password: "",
  urls: [],
  totp: "",
  notes: "",
  fields:
    kind === "card"
      ? [
          { name: "cardholder", value: "", secret: false },
          { name: "number", value: "", secret: true },
          { name: "expiry", value: "", secret: false },
          { name: "cvv", value: "", secret: true },
          { name: "pin", value: "", secret: true },
        ]
      : kind === "identity"
        ? [
            { name: "full_name", value: "", secret: false },
            { name: "id_number", value: "", secret: true },
            { name: "phone", value: "", secret: false },
            { name: "email", value: "", secret: false },
            { name: "country", value: "", secret: false },
            { name: "province", value: "", secret: false },
            { name: "city", value: "", secret: false },
            { name: "district", value: "", secret: false },
            { name: "address", value: "", secret: false },
            { name: "postal_code", value: "", secret: false },
          ]
        : [],
  tags: [],
  favorite: false,
});

// Looked up as `kindLabel[kind]` / `fieldLabel[name]`, so each read calls t() and follows the current language.
export const kindLabel: Record<ItemKind, string> = new Proxy({} as Record<ItemKind, string>, {
  get: (_, kind) => t(`common.kind.${String(kind)}`),
});

// Unknown field names return undefined, so callers can fall back to the raw name.
export const fieldLabel: Record<string, string> = new Proxy({} as Record<string, string>, {
  get: (_, name) => {
    const key = `common.field.${String(name)}`;
    const text = t(key);
    return text === key ? undefined as unknown as string : text;
  },
});

export type Latest = { version: string; extension: string; notes: string[]; url: string };
export type UpdateState = { current: string; latest: Latest | null; available: boolean };
