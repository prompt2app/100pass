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
  /** This computer has Touch ID / Windows Hello set up. */
  biometric_available: boolean;
  /** "touch_id" | "windows_hello" | "" */
  biometric_kind: string;
  /** The lock screen can offer the fingerprint (a key is kept in memory and the setting is on). */
  quick_unlock_ready: boolean;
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

/** Source ids match the Rust `Source` enum; `null` means automatic detection. The documents (pdf, excel, word,
 *  text) are recognised from the file and never picked in the list. */
export type ImportSource =
  | "onepassword" | "chrome" | "edge" | "apple" | "firefox" | "bitwarden" | "lastpass" | "dashlane"
  | "keepass" | "protonpass" | "nordpass" | "enpass" | "keeper" | "roboform" | "other"
  | "pdf" | "excel" | "word" | "text";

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
  /** Touch ID / Windows Hello unlock (works until the app quits). */
  biometric_unlock: boolean;
}

export const api = {
  status: () => invoke<Status>("status"),
  createAccount: (email: string, password: string) => invoke<string>("create_account", { email, password }),
  unlock: (password: string, accountKey?: string) => invoke<number>("unlock", { password, accountKey: accountKey || null }),
  /** Rejects with "cancelled" when the user dismissed the system prompt. */
  biometricUnlock: () => invoke<number>("biometric_unlock"),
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
  /** Renames a tag on every item (a name that is already a tag merges the two); returns how many items changed. */
  renameTag: (from: string, to: string) => invoke<number>("rename_tag", { from, to }),
  /** Removes a tag from every item; the items stay. */
  deleteTag: (tag: string) => invoke<number>("delete_tag", { tag }),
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

// ---------- card / identity fields ----------

/** The fixed fields of a card and an identity, in display order. Secret ones are masked. */
/** A card's billing address (optional): US / international checkouts ask for it next to the card. */
export const BILLING_FIELDS = ["address", "city", "province", "postal_code", "country", "phone"] as const;
export const CARD_FIELDS = ["cardholder", "number", "expiry", "cvv", "pin", ...BILLING_FIELDS] as const;
export const IDENTITY_FIELDS = ["full_name", "id_number", "phone", "email", "country", "province", "city", "district", "address", "postal_code"] as const;
const SECRET_FIELDS = new Set(["number", "cvv", "pin", "id_number"]);

// Labels other apps use (1Password in Chinese / English / Japanese, Bitwarden, CSV headers) for our fields.
const ALIASES: Partial<Record<ItemKind, Record<string, string>>> = {
  card: {
    "持卡人": "cardholder", "持卡人姓名": "cardholder", "cardholder name": "cardholder", "name on card": "cardholder", "カード名義人": "cardholder", "名義人": "cardholder",
    "号码": "number", "卡号": "number", "card number": "number", "cardnumber": "number", "ccnum": "number", "银行卡号": "number", "信用卡号": "number", "カード番号": "number",
    "类型": "brand", "卡类型": "brand", "卡组织": "brand", "type": "brand", "card type": "brand", "ブランド": "brand", "カード種別": "brand",
    "有效期": "expiry", "有效期至": "expiry", "expiry date": "expiry", "expiration": "expiry", "expiration date": "expiry", "expires": "expiry", "有効期限": "expiry",
    "验证码": "cvv", "安全码": "cvv", "校验码": "cvv", "cvc": "cvv", "cvv2": "cvv", "verification number": "cvv", "security code": "cvv", "セキュリティコード": "cvv",
    "pin 码": "pin", "pin码": "pin", "取款密码": "pin", "暗証番号": "pin",
  },
  identity: {
    "姓名": "full_name", "name": "full_name", "full name": "full_name", "氏名": "full_name",
    "身份证号": "id_number", "身份证": "id_number", "证件号": "id_number", "id number": "id_number",
    "手机": "phone", "手机号": "phone", "电话": "phone", "默认电话": "phone", "phone": "phone", "mobile": "phone", "電話番号": "phone", "電話": "phone",
    "邮箱": "email", "电子邮件": "email", "电子邮箱": "email", "e-mail": "email", "メール": "email", "メールアドレス": "email",
    "收货人": "full_name", "收件人": "full_name", "联系人": "full_name", "recipient": "full_name", "お名前": "full_name",
    "联系电话": "phone", "手机号码": "phone", "电话号码": "phone", "tel": "phone", "telephone": "phone", "phone number": "phone", "携帯電話": "phone",
    "email address": "email", "邮件": "email",
    "国家": "country", "国家/地区": "country", "国家或地区": "country", "country": "country", "country/region": "country", "国": "country",
    "省": "province", "省份": "province", "州": "province", "省/州": "province", "州/省": "province", "state": "province", "province": "province", "region": "province", "state/province": "province", "都道府県": "province",
    "市": "city", "城市": "city", "city": "city", "town": "city", "市区町村": "city",
    "区": "district", "区县": "district", "区/县": "district", "县": "district", "district": "district", "county": "district",
    "地址": "address", "详细地址": "address", "街道": "address", "街道地址": "address", "收货地址": "address", "邮寄地址": "address", "账单地址": "address", "street": "address", "street address": "address",
    "address": "address", "address line 1": "address", "住所": "address", "番地": "address",
    "邮编": "postal_code", "邮政编码": "postal_code", "zip": "postal_code", "zip code": "postal_code", "zipcode": "postal_code", "postal code": "postal_code", "postcode": "postal_code", "郵便番号": "postal_code",
  },
};

// A card's billing address uses the identity's address labels (街道, 城市, 州, 邮编, 电话 ...).
for (const [label, name] of Object.entries(ALIASES.identity ?? {})) {
  if ((BILLING_FIELDS as readonly string[]).includes(name) && !(label in ALIASES.card!)) ALIASES.card![label] = name;
}

/** "202806", "2028-06", "06/2028", "0628" → "06/28" (what cards print); anything else unchanged. */
export function formatExpiry(v: string): string {
  const parts = v.split(/\D+/).filter(Boolean);
  let m = "", y = "";
  if (parts.length === 2) [m, y] = parts[0].length === 4 ? [parts[1], parts[0]] : [parts[0], parts[1]];
  else if (parts.length === 1 && parts[0].length === 6) [m, y] = parts[0].startsWith("20") ? [parts[0].slice(4), parts[0].slice(0, 4)] : [parts[0].slice(0, 2), parts[0].slice(2)];
  else if (parts.length === 1 && parts[0].length === 4) [m, y] = [parts[0].slice(0, 2), parts[0].slice(2)];
  const mm = Number(m);
  if (!(mm >= 1 && mm <= 12) || !(y.length === 2 || y.length === 4)) return v;
  return `${String(mm).padStart(2, "0")}/${y.slice(-2)}`;
}

/** Our field name for a field of this kind ("号码" → "number"), or the name itself. */
export function canonicalField(kind: ItemKind, name: string): string {
  const n = name.trim();
  return ALIASES[kind]?.[n.toLowerCase()] ?? n;
}

/**
 * Card / identity fields under our own names, the fixed ones first in display order (empty ones added),
 * then the rest as they were. Imported labels are renamed, the expiry gets the MM/YY form, and a 1Password
 * address (stored as JSON) is split into its parts.
 */
export function normalizeFields(kind: ItemKind, fields: Field[]): Field[] {
  const fixed: readonly string[] = kind === "card" ? CARD_FIELDS : kind === "identity" ? IDENTITY_FIELDS : [];
  if (!fixed.length) return fields;
  const byName = new Map<string, Field>();
  const rest: Field[] = [];
  for (const f of fields) {
    const name = canonicalField(kind, f.name);
    if ((fixed.includes(name) || name === "brand") && !byName.has(name)) byName.set(name, { ...f, name, secret: f.secret || SECRET_FIELDS.has(name) });
    else rest.push(f);
  }
  const addr = byName.get("address");
  if (kind === "identity" && addr && addr.value.trim().startsWith("{")) {
    try {
      const o = JSON.parse(addr.value) as Record<string, string>;
      const put = (name: string, v?: string) => {
        if (v && !byName.get(name)?.value) byName.set(name, { name, value: v, secret: false });
      };
      byName.set("address", { ...addr, value: o.street ?? "" });
      put("city", o.city);
      put("province", o.state);
      put("postal_code", o.zip);
      put("country", o.country);
    } catch {
      /* not JSON after all: keep as typed */
    }
  }
  // Bank PINs are 4–6 digits: a 3-digit "PIN" on a card without a CVV is the CVV in the wrong box.
  const pin = byName.get("pin");
  if (kind === "card" && pin && /^\d{3}$/.test(pin.value.trim()) && !byName.get("cvv")?.value) {
    byName.set("cvv", { ...pin, name: "cvv" });
    byName.delete("pin");
  }
  const exp = byName.get("expiry");
  if (exp) byName.set("expiry", { ...exp, value: formatExpiry(exp.value) });
  const out: Field[] = fixed.map((name) => byName.get(name) ?? { name, value: "", secret: SECRET_FIELDS.has(name) });
  // The card network is judged from the number; a stated one is kept, just not shown as a box.
  const brand = byName.get("brand");
  return brand ? [...out, brand, ...rest] : [...out, ...rest];
}

/** "6228480012346511" → "6228 4800 1234 6511" (Amex: 4-6-5). */
export function groupDigits(v: string): string {
  const d = v.replace(/\D/g, "");
  if (d !== v.replace(/\s/g, "")) return v; // not just digits: leave as typed
  if (/^3[47]/.test(d)) return [d.slice(0, 4), d.slice(4, 10), d.slice(10)].filter(Boolean).join(" ");
  return d.replace(/(\d{4})(?=\d)/g, "$1 ");
}

/** Card network name from the number (same ranges as vault-core's card_brand). */
export function cardBrandOf(n: string): string | null {
  const d = n.replace(/\D/g, "");
  if (d.length < 6) return null;
  const p2 = Number(d.slice(0, 2));
  const p4 = Number(d.slice(0, 4));
  if (d.startsWith("4")) return "Visa";
  if ((p2 >= 51 && p2 <= 55) || (p4 >= 2221 && p4 <= 2720)) return "Mastercard";
  if (p2 === 34 || p2 === 37) return "American Express";
  if (p4 >= 3528 && p4 <= 3589) return "JCB";
  if (p2 === 62 || p2 === 81) return t("common.brand.unionpay");
  if (p4 === 6011 || p2 === 65 || (p4 >= 6440 && p4 <= 6499)) return "Discover";
  if (p2 === 36 || p2 === 38 || p2 === 39 || (p4 >= 3000 && p4 <= 3059)) return "Diners Club";
  return null;
}

/**
 * Pasted text like "街道：123 River Road\n城市：Wilmington\n州：Delaware" → { address: ..., city: ..., province: ... }.
 * Lines are "label: value" (Chinese or ASCII colon, or a tab); labels go through the same aliases as imports.
 * Lines without a known label are recognised by shape where that is safe: e-mail, phone, postal code, card number.
 */
export function parseLabeledText(kind: ItemKind, text: string): Record<string, string> {
  return parsePasted(kind, text).fields;
}

/**
 * parseLabeledText plus the labelled lines that match none of the fixed boxes ("开户行：招商银行"), which the
 * editor adds as extra fields so nothing pasted is lost.
 */
export function parsePasted(kind: ItemKind, text: string): { fields: Record<string, string>; extra: [string, string][] } {
  const fixed: readonly string[] = kind === "card" ? CARD_FIELDS : kind === "identity" ? IDENTITY_FIELDS : [];
  const out: Record<string, string> = {};
  const extra: [string, string][] = [];
  const lines = text.split(/\r?\n|[;；]/).map((l) => l.trim()).filter(Boolean);
  const loose: string[] = [];
  // Known labels, longest first, so "卡号 6222 …" / "Card number 4111 …" work without a colon too.
  const labels = [...Object.keys(ALIASES[kind] ?? {}), ...fixed].sort((a, b) => b.length - a.length);
  for (const line of lines) {
    const m = line.match(/^([^:：=\t]{1,24})\s*[:：=\t]\s*(.+)$/);
    let name = m ? canonicalField(kind, m[1].trim()) : "";
    let value = m ? m[2].trim() : "";
    if (!fixed.includes(name)) {
      const lower = line.toLowerCase();
      const label = labels.find((l) => lower.startsWith(l) && /^[\s:：=\-—]/.test(line.slice(l.length)));
      if (label) {
        name = canonicalField(kind, label);
        value = line.slice(label.length).replace(/^[\s:：=\-—]+/, "").trim();
      }
    }
    if (fixed.includes(name) && value && !out[name]) out[name] = value;
    else if (m && !fixed.includes(name) && m[2].trim()) extra.push([m[1].trim(), m[2].trim()]);
    else loose.push(m ? m[2].trim() : line);
  }
  for (const v of loose) {
    const digits = v.replace(/[\s-]/g, "");
    if (kind === "identity" && !out.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) out.email = v;
    else if (!out.phone && /^\+?[\d\s()-]{7,}$/.test(v) && digits.replace(/[()+]/g, "").length >= 7) out.phone = v;
    else if (kind === "card" && !out.number && /^\d{12,19}$/.test(digits)) out.number = digits;
  }
  if (out.number) out.number = out.number.replace(/[\s-]/g, "");
  if (out.expiry) out.expiry = formatExpiry(out.expiry);
  return { fields: out, extra };
}

/** Fields worth saving: fixed fields left empty are dropped again. */
export function compactFields(kind: ItemKind, fields: Field[]): Field[] {
  const fixed: readonly string[] = kind === "card" ? CARD_FIELDS : kind === "identity" ? IDENTITY_FIELDS : [];
  return fields.filter((f) => !(fixed.includes(f.name) && !f.value.trim()) && (f.name.trim() || f.value.trim()));
}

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

/** Newest release on the official site, worded for the interface language and this OS / CPU. */
export type UpdateState = {
  current: string;
  /** "" before the first successful check. */
  latest: string;
  available: boolean;
  date: string;
  /** Up to three points. */
  notes: string[];
  /** Installer for this platform, or the release page. */
  download_url: string;
  /** Release page in the interface language. */
  page_url: string;
};
