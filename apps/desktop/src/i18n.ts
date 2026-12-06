// Interface language: 中文 / English / 日本語.
// The Rust side resolves "auto" against the system language (ui_language command), so the
// front end and the tray menu / error messages always use the same language.
// Strings live in ./locales/*.ts, one file per area, each with zh / en / ja tables.
import { useSyncExternalStore } from "react";
import app from "./locales/app";
import common from "./locales/common";
import importer from "./locales/import";

export type Lang = "zh" | "en" | "ja";
export const LANGS: Lang[] = ["zh", "en", "ja"];
export const LANG_NAMES: Record<Lang, string> = { zh: "中文", en: "English", ja: "日本語" };
/** BCP 47 tag for dates and numbers. */
export const LOCALE: Record<Lang, string> = { zh: "zh-CN", en: "en-US", ja: "ja-JP" };

export type Table = Record<string, string>;
export type Tables = Record<Lang, Table>;

const TABLES: Tables = { zh: {}, en: {}, ja: {} };
for (const part of [common, app, importer] as Tables[]) {
  for (const l of LANGS) Object.assign(TABLES[l], part[l]);
}

let current: Lang = "zh";
const listeners = new Set<() => void>();

export function getLang(): Lang {
  return current;
}

export function setLang(lang: Lang) {
  current = LANGS.includes(lang) ? lang : "en";
  document.documentElement.lang = LOCALE[current];
  listeners.forEach((f) => f());
}

/** Re-render when the language changes. */
export function useLang(): Lang {
  return useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => current,
  );
}

/** Text for `key` in the current language; `{name}` placeholders are filled from `vars`.
 *  Missing keys fall back to English, then Chinese, then the key itself. */
export function t(key: string, vars?: Record<string, string | number>): string {
  let s = TABLES[current][key] ?? TABLES.en[key] ?? TABLES.zh[key] ?? key;
  if (vars) s = s.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? String(vars[k]) : `{${k}}`));
  return s;
}

/** For checks: every key and its three versions. */
export const _TABLES = TABLES;
