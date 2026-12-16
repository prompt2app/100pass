import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { setUiScale, UI_SCALES, useUiScale } from "./uiScale";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ImportPanel } from "./ImportPanel";
import { openFeedback } from "./feedback";
import { getLang, LANG_NAMES, LANGS, LOCALE, setLang, t, useLang, type Lang } from "./i18n";
import {
  CardArt,
  IconCard,
  IconEye,
  IconEyeOff,
  IconFingerprint,
  IconIdentity,
  IconKey,
  IconLock,
  IconNote,
  NavIcon,
} from "./icons";
import {
  api,
  AuditReport,
  canonicalField,
  BILLING_FIELDS,
  CARD_FIELDS,
  cardBrandOf,
  compactFields,
  emptyItem,
  Field,
  fieldLabel,
  formatExpiry,
  groupDigits,
  IDENTITY_FIELDS,
  normalizeFields,
  parseLabeledText,
  parsePasted,
  Issue,
  Item,
  ItemData,
  ItemKind,
  ItemSummary,
  kindLabel,
  ListFilter,
  PasswordOptions,
  Settings,
  Status,
  TotpCode,
  UpdateState,
} from "./api";

// ---------- small helpers ----------

const errText = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
// The Rust side words its "locked" error in the current language, so match all three.
const isLockedError = (e: unknown) => /锁定|locked|ロックされています/i.test(errText(e));
const fmtTime = (ms: number) => new Date(ms).toLocaleString(LOCALE[getLang()], { hour12: false });

function useToast() {
  const [toast, setToast] = useState<{ text: string; error?: boolean } | null>(null);
  const timer = useRef<number>(undefined);
  const show = useCallback((text: string, error = false) => {
    setToast({ text, error });
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setToast(null), error ? 4000 : 1800);
  }, []);
  const node = toast ? <div className={`toast ${toast.error ? "error" : ""}`}>{toast.text}</div> : null;
  return { show, node };
}

type Toast = (text: string, error?: boolean) => void;

function emergencyKitText(accountKey: string, email: string) {
  return [
    t("app.kit.title"),
    "================",
    "",
    t("app.kit.intro"),
    "",
    t("app.kit.keyLine", { key: accountKey }),
    t("app.kit.passLine"),
    "",
    t("app.kit.email", { email: email || t("app.kit.noEmail") }),
    t("app.kit.time", { time: fmtTime(Date.now()) }),
    "",
    t("app.kit.tipPrint"),
    t("app.kit.tipLoss"),
  ].join("\n");
}

// ---------- root ----------

export default function App() {
  const [status, setStatus] = useState<Status | null>(null);
  const [newKey, setNewKey] = useState<string | null>(null);
  const toast = useToast();

  const refresh = useCallback(() => api.status().then(setStatus), []);
  useEffect(() => {
    refresh();
    const un = listen("vault-locked", () => {
      refresh();
      toast.show(t("app.toast.autoLocked"));
    });
    return () => {
      un.then((f) => f());
    };
  }, [refresh, toast.show]);

  // Menu 检查更新… (macOS app menu, tray): check now and say what came out, also "up to date".
  useEffect(() => {
    const un = listen("update://check", () => void checkUpdateNow(toast.show));
    return () => {
      un.then((f) => f());
    };
  }, [toast.show]);

  // Menu 反馈问题… (macOS app menu and Help menu, tray): the feedback dialog.
  useEffect(() => {
    const un = listen("feedback://open", () => void openFeedback());
    return () => {
      un.then((f) => f());
    };
  }, []);

  if (!status) return null;
  let screen;
  if (newKey) {
    screen = <AccountKeyScreen accountKey={newKey} email={status.email} toast={toast.show} onDone={() => setNewKey(null)} />;
  } else if (!status.initialized) {
    screen = (
      <SetupScreen
        onCreated={(k) => {
          setNewKey(k);
          refresh();
        }}
      />
    );
  } else if (!status.unlocked) {
    screen = (
      <UnlockScreen
        status={status}
        onUnlocked={(saved) => {
          refresh();
          if (saved > 0) toast.show(t("app.toast.savedFromBrowser", { n: saved }));
        }}
      />
    );
  } else {
    screen = <MainScreen status={status} toast={toast.show} onLocked={refresh} />;
  }
  return (
    <>
      {screen}
      {toast.node}
    </>
  );
}

// ---------- setup / unlock ----------

function StrengthBar({ password }: { password: string }) {
  const [bits, setBits] = useState(0);
  useEffect(() => {
    api.strength(password).then(([b]) => setBits(b));
  }, [password]);
  const level = bits < 40 ? 0 : bits < 60 ? 1 : bits < 80 ? 2 : 3;
  const labels = [t("app.strength.weak"), t("app.strength.fair"), t("app.strength.strong"), t("app.strength.veryStrong")];
  if (!password) return null;
  return (
    <div className="strength">
      <div className={`bar l${level}`} style={{ width: `${Math.min(100, bits)}%` }} />
      <span>{labels[level]}</span>
    </div>
  );
}

function SetupScreen({ onCreated }: { onCreated: (accountKey: string) => void }) {
  const [email, setEmail] = useState("");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pw !== pw2) return setError(t("app.setup.errMismatch"));
    if (pw.length < 8) return setError(t("app.setup.errShort"));
    setBusy(true);
    setError("");
    try {
      onCreated(await api.createAccount(email, pw));
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center">
      <form className="card auth" onSubmit={submit}>
        <h1>{t("app.setup.title")}</h1>
        <p className="muted">{t("app.setup.intro")}</p>
        <label>
          {t("app.setup.email")}
          <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" />
        </label>
        <label>
          {t("app.common.masterPassword")}
          <input value={pw} onChange={(e) => setPw(e.target.value)} type="password" autoFocus />
        </label>
        <StrengthBar password={pw} />
        <label>
          {t("app.setup.again")}
          <input value={pw2} onChange={(e) => setPw2(e.target.value)} type="password" />
        </label>
        <CapsLockHint />
        {error && <div className="error-text">{error}</div>}
        <button className="primary" disabled={busy}>
          {busy ? t("app.setup.generating") : t("app.setup.create")}
        </button>
      </form>
    </div>
  );
}

function AccountKeyScreen({
  accountKey,
  email,
  toast,
  onDone,
}: {
  accountKey: string;
  email: string;
  toast: Toast;
  onDone: () => void;
}) {
  const [saved, setSaved] = useState(false);
  const saveKit = async () => {
    const path = await save({ defaultPath: t("app.kit.fileName") });
    if (!path) return;
    await api.saveTextFile(path, emergencyKitText(accountKey, email));
    toast(t("app.toast.savedKit"));
  };
  return (
    <div className="center">
      <div className="card auth">
        <h1>{t("app.key.title")}</h1>
        <p className="muted">{t("app.key.intro")}</p>
        <div className="account-key">{accountKey}</div>
        <div className="row">
          <button onClick={saveKit}>{t("app.key.saveKit")}</button>
          <button
            onClick={() => {
              api.copyText(accountKey);
              toast(t("app.toast.copiedSecret"));
            }}
          >
            {t("app.btn.copy")}
          </button>
        </div>
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          {t("app.key.checkbox")}
        </label>
        <button className="primary" disabled={!saved} onClick={onDone}>
          {t("app.key.start")}
        </button>
      </div>
    </div>
  );
}

function UnlockScreen({ status, onUnlocked }: { status: Status; onUnlocked: (saved: number) => void }) {
  const [pw, setPw] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const quick = status.quick_unlock_ready;
  const bioLabel = status.biometric_kind === "windows_hello" ? t("app.unlock.hello") : t("app.unlock.touchId");
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const saved = await api.unlock(pw, status.has_account_key ? undefined : key);
      onUnlocked(saved);
    } catch (err) {
      setError(errText(err));
      setPw("");
    } finally {
      setBusy(false);
    }
  };
  // One system prompt at a time; `endedAt` stops the window's own focus coming back after the
  // prompt closes from asking again (a cancel would otherwise loop).
  const prompt = useRef({ busy: false, endedAt: 0 });
  const done = useRef(onUnlocked);
  done.current = onUnlocked;
  const bio = useCallback(async () => {
    if (prompt.current.busy) return;
    prompt.current.busy = true;
    setError("");
    try {
      done.current(await api.biometricUnlock());
    } catch (err) {
      const text = errText(err);
      if (text !== "cancelled") setError(text);
    } finally {
      prompt.current = { busy: false, endedAt: Date.now() };
    }
  }, []);
  // Ask when the user comes back to the window (from another app, the tray, the browser extension),
  // not when the lock screen appears: it appears in the background (idle, sleep) and right after the
  // user clicked "Lock" here, where an instant prompt (Windows Hello face) would undo the lock.
  useEffect(() => {
    if (!quick) return;
    const maybeAsk = () => {
      if (document.hasFocus() && Date.now() - prompt.current.endedAt > 2000) void bio();
    };
    window.addEventListener("focus", maybeAsk);
    return () => window.removeEventListener("focus", maybeAsk);
  }, [quick, bio]);
  return (
    <div className="center">
      <form className="card auth" onSubmit={submit}>
        <div className="lock-icon">🔒</div>
        <h1>{t("app.unlock.title")}</h1>
        {status.email && <p className="muted">{status.email}</p>}
        {quick && (
          <>
            <button type="button" className="bio-btn" onClick={() => void bio()}>
              <IconFingerprint size={22} />
              {bioLabel}
            </button>
            <div className="muted small-text bio-or">{t("app.unlock.orPassword")}</div>
          </>
        )}
        {!status.has_account_key && (
          <label>
            {t("app.unlock.keyLabel")}
            <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="K1XX-XXXX-…" />
          </label>
        )}
        <label>
          {t("app.common.masterPassword")}
          <input value={pw} onChange={(e) => setPw(e.target.value)} type="password" autoFocus={!quick} />
        </label>
        <CapsLockHint />
        {error && <div className="error-text">{error}</div>}
        <button className="primary" disabled={busy || !pw}>
          {busy ? t("app.unlock.busy") : t("app.btn.unlock")}
        </button>
      </form>
    </div>
  );
}

/**
 * "大写锁定已打开" under password boxes. Replaces WebKit's own ⇪ badge inside the box (hidden in CSS), which is
 * a black icon that can hardly be seen in dark mode.
 */
function CapsLockHint() {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const f = (e: KeyboardEvent | MouseEvent) => {
      if (typeof e.getModifierState === "function") setOn(e.getModifierState("CapsLock"));
    };
    window.addEventListener("keydown", f);
    window.addEventListener("keyup", f);
    window.addEventListener("mousedown", f);
    return () => {
      window.removeEventListener("keydown", f);
      window.removeEventListener("keyup", f);
      window.removeEventListener("mousedown", f);
    };
  }, []);
  return on ? <div className="caps-hint">⇪ {t("app.capsLock")}</div> : null;
}

// ---------- main ----------

type View =
  | { type: "list"; filter: ListFilter; label: string }
  | { type: "audit" }
  | { type: "settings" };

const KINDS: ItemKind[] = ["login", "note", "card", "identity"];
const kindIcon = { login: IconKey, note: IconNote, card: IconCard, identity: IconIdentity };

function MainScreen({ status, toast, onLocked }: { status: Status; toast: Toast; onLocked: () => void }) {
  const [view, setView] = useState<View>({ type: "list", filter: {}, label: t("app.nav.all") });
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [tags, setTags] = useState<[string, number][]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; data: ItemData } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const filter = view.type === "list" ? view.filter : null;
  const newKind = view.type === "list" && !view.filter.trash ? view.filter.kind ?? null : null;
  const reload = useCallback(async () => {
    try {
      setTags(await api.tags());
      if (filter) setItems(await api.list({ ...filter, query }));
    } catch (e) {
      if (isLockedError(e)) onLocked();
    }
  }, [filter, query, onLocked]);

  useEffect(() => {
    reload();
  }, [reload]);

  const lock = useCallback(async () => {
    await api.lock();
    clearSiteIcons();
    onLocked();
  }, [onLocked]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "l") {
        e.preventDefault();
        lock();
      } else if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (mod && e.key.toLowerCase() === "n") {
        e.preventDefault();
        // ⌘N creates the kind of the category on screen (银行卡, 身份信息 ...), else a login.
        setEditing({ id: null, data: emptyItem(newKind ?? "login") });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lock, newKind]);

  const go = (v: View) => {
    setView(v);
    setSelected(null);
    setEditing(null);
  };
  const isActive = (label: string) => view.type === "list" && view.label === label;

  // Bumped after a tag is renamed or deleted, so the open item shows its new tags.
  const [itemRev, setItemRev] = useState(0);
  /** A tag was renamed (`to`) or deleted (`to` null) in the sidebar: a list of that tag follows it. */
  const afterTagChange = (from: string, to: string | null) => {
    setItemRev((r) => r + 1);
    if (view.type === "list" && view.filter.tag === from) {
      // Changing the view reloads the list; reloading here too would race it with the old filter.
      setView(to ? { type: "list", filter: { ...view.filter, tag: to }, label: `#${to}` } : { type: "list", filter: {}, label: t("app.nav.all") });
    } else {
      reload();
    }
  };

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">100Pass<span className="brand-zh">{t("app.brand.zh")}</span></div>
        <nav>
          <button className={isActive(t("app.nav.all")) ? "active" : ""} onClick={() => go({ type: "list", filter: {}, label: t("app.nav.all") })}>
            <span className="nav-label"><NavIcon name="all" />{t("app.nav.all")}</span>
          </button>
          <button
            className={isActive(t("app.nav.favorites")) ? "active" : ""}
            onClick={() => go({ type: "list", filter: { favorites: true }, label: t("app.nav.favorites") })}
          >
            <span className="nav-label"><NavIcon name="star" />{t("app.nav.favorites")}</span>
          </button>
          <div className="nav-title">{t("app.nav.kinds")}</div>
          {KINDS.map((k) => {
            return (
              <button
                key={k}
                className={isActive(kindLabel[k]) ? "active" : ""}
                onClick={() => go({ type: "list", filter: { kind: k }, label: kindLabel[k] })}
              >
                <span className="nav-label"><NavIcon name={k} />{kindLabel[k]}</span>
              </button>
            );
          })}
          {tags.length > 0 && <div className="nav-title">{t("app.nav.tags")}</div>}
          {tags.map(([tag, n]) => (
            <TagNav
              key={tag}
              tag={tag}
              count={n}
              active={isActive(`#${tag}`)}
              tags={tags.map(([x]) => x)}
              toast={toast}
              onOpen={() => go({ type: "list", filter: { tag }, label: `#${tag}` })}
              onChanged={afterTagChange}
            />
          ))}
          <div className="nav-title">{t("app.nav.tools")}</div>
          <button className={view.type === "audit" ? "active" : ""} onClick={() => go({ type: "audit" })}>
            <span className="nav-label"><NavIcon name="audit" />{t("app.nav.audit")}</span>
          </button>
          <button
            className={isActive(t("app.nav.trash")) ? "active" : ""}
            onClick={() => go({ type: "list", filter: { trash: true }, label: t("app.nav.trash") })}
          >
            <span className="nav-label"><NavIcon name="trash" />{t("app.nav.trash")}</span>
          </button>
        </nav>
        <UpdateCard />
        {/* Bottom row: 设置 and 锁定 side by side (both seldom used; settings at the bottom-left as usual). */}
        <div className="side-foot">
          <button className={`lock-btn${view.type === "settings" ? " active" : ""}`} onClick={() => go({ type: "settings" })}>
            <NavIcon name="settings" /> {t("app.nav.settings")}
          </button>
          <button className="lock-btn" onClick={lock} title={t("app.lock.hint")}>
            <IconLock /> {t("app.btn.lock")}
          </button>
        </div>
      </aside>

      {view.type === "list" && (
        <>
          <section className="list">
            <div className="list-head">
              <input
                ref={searchRef}
                className="search"
                placeholder={t("app.search.placeholder", { label: view.label })}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {!view.filter.trash && (
                <NewItemButton
                  kind={view.filter.kind ?? null}
                  onPick={(k) => { setSelected(null); setEditing({ id: null, data: emptyItem(k) }); }}
                />
              )}
            </div>
            {view.filter.trash && items.length > 0 && (
              <button
                className="danger small block"
                onClick={async () => {
                  if (!window.confirm(t("app.list.confirmEmpty"))) return;
                  const n = await api.emptyTrash();
                  toast(t("app.toast.purgedCount", { n }));
                  setSelected(null);
                  reload();
                }}
              >
                {t("app.list.clearTrash")}
              </button>
            )}
            <ul>
              {items.map((i) => (
                <li
                  key={i.id}
                  className={selected === i.id ? "selected" : ""}
                  onClick={() => {
                    setEditing(null);
                    setSelected(i.id);
                  }}
                >
                  <Avatar title={i.title} kind={i.kind} url={i.url} cardBrand={i.card_brand} />
                  <div className="li-text">
                    <div className="li-title">
                      {i.title || t("app.common.untitled")} {i.favorite && <span className="star">★</span>}
                    </div>
                    <div className="li-sub">{i.subtitle || (i.url ?? "")}</div>
                  </div>
                </li>
              ))}
              {items.length === 0 && (
                <li className="empty">
                  {query ? t("app.list.empty") : view.filter.trash ? t("app.list.trashEmpty") : t("app.list.noItems")}
                  {!query && !view.filter.trash && view.filter.kind && (
                    <button
                      className="link block"
                      onClick={() => { setSelected(null); setEditing({ id: null, data: emptyItem(view.filter.kind!) }); }}
                    >
                      {t("app.list.newKind", { kind: kindLabel[view.filter.kind] })}
                    </button>
                  )}
                </li>
              )}
            </ul>
          </section>
          <section className="detail">
            {editing ? (
              <ItemEditor
                key={editing.id ?? "new"}
                initial={editing.data}
                isNew={!editing.id}
                toast={toast}
                onCancel={() => setEditing(null)}
                onSave={async (data) => {
                  const saved = editing.id ? await api.update(editing.id, data) : await api.create(data);
                  setEditing(null);
                  setSelected(saved.id);
                  toast(t("app.toast.saved"));
                  reload();
                }}
              />
            ) : selected ? (
              <ItemView
                key={`${selected}:${itemRev}`}
                id={selected}
                cardBrand={items.find((i) => i.id === selected)?.card_brand ?? null}
                toast={toast}
                onEdit={(it) => setEditing({ id: it.id, data: structuredClone(it.data) })}
                onChanged={(stillExists) => {
                  if (!stillExists) setSelected(null);
                  reload();
                }}
              />
            ) : (
              <div className="placeholder">{t("app.detail.pick")}</div>
            )}
          </section>
        </>
      )}
      {view.type === "audit" && (
        <section className="wide">
          <AuditView
            onOpen={(id) => {
              go({ type: "list", filter: {}, label: t("app.nav.all") });
              setSelected(id);
            }}
          />
        </section>
      )}
      {view.type === "settings" && (
        <section className="wide">
          <SettingsView status={status} toast={toast} onImported={reload} />
        </section>
      )}
    </div>
  );
}

/** ＋: a menu of kinds; inside a kind's category (银行卡, 身份信息 ...) it creates that kind directly. */
function NewItemButton({ onPick, kind }: { onPick: (k: ItemKind) => void; kind: ItemKind | null }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="new-btn">
      <button
        className="primary icon"
        onClick={() => (kind ? onPick(kind) : setOpen(!open))}
        title={kind ? t("app.list.newKind", { kind: kindLabel[kind] }) : t("app.new.hint")}
      >
        ＋
      </button>
      {open && (
        <div className="menu" onMouseLeave={() => setOpen(false)}>
          {KINDS.map((k) => (
            <button
              key={k}
              onClick={() => {
                setOpen(false);
                onPick(k);
              }}
            >
              {kindLabel[k]}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/**
 * A tag in the sidebar. A click lists its items; ⋯ (or a right-click) offers 重命名 / 删除标签, which change the tag
 * on every item at once. A double-click renames too. Renaming to an existing tag merges the two, which takes Enter;
 * leaving the box saves a plain rename only.
 */
function TagNav({
  tag,
  count,
  active,
  tags,
  toast,
  onOpen,
  onChanged,
}: {
  tag: string;
  count: number;
  active: boolean;
  /** Every tag name, to see when a rename merges into an existing tag. */
  tags: string[];
  toast: Toast;
  onOpen: () => void;
  /** After a rename (`to` = the new name) or a delete (`to` = null). */
  onChanged: (from: string, to: string | null) => void;
}) {
  const [menu, setMenu] = useState(false);
  /** The rename box's text; null when not renaming. */
  const [name, setName] = useState<string | null>(null);
  const row = useRef<HTMLDivElement>(null);
  const busy = useRef(false);
  // Whether the rename box is open, as a ref: a blur fired while the box goes away (after Escape or a save)
  // runs an old handler, which must not save again.
  const renaming = useRef(false);
  const startRename = () => {
    setMenu(false);
    renaming.current = true;
    setName(tag);
  };
  const closeRename = () => {
    renaming.current = false;
    setName(null);
  };

  useEffect(() => {
    if (!menu) return;
    const outside = (e: MouseEvent) => {
      if (!row.current?.contains(e.target as Node)) setMenu(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("mousedown", outside);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", outside);
      document.removeEventListener("keydown", esc);
    };
  }, [menu]);

  const target = name?.trim() ?? "";
  const invalid = /[,，]/.test(target);
  const merges = target !== tag && tags.includes(target);

  /** `enter`: saved with Enter. Leaving the box (blur) cancels what Enter would have to confirm. */
  const save = async (enter: boolean) => {
    if (busy.current || !renaming.current) return;
    if (!target || target === tag) return closeRename();
    if (invalid || (merges && !enter)) {
      // Enter on a bad name keeps the box open with its hint; leaving the box drops the edit.
      if (!enter) closeRename();
      return;
    }
    busy.current = true;
    try {
      await api.renameTag(tag, target);
      closeRename();
      toast(t(merges ? "app.tags.merged" : "app.tags.renamed", { tag: target }));
      onChanged(tag, target);
    } catch (e) {
      toast(errText(e), true);
    } finally {
      busy.current = false;
    }
  };

  const remove = async () => {
    setMenu(false);
    if (!window.confirm(t("app.tags.confirmDelete", { tag, n: count }))) return;
    try {
      await api.deleteTag(tag);
      toast(t("app.tags.deleted", { tag }));
      onChanged(tag, null);
    } catch (e) {
      toast(errText(e), true);
    }
  };

  if (name !== null) {
    return (
      <div className="tag-row">
        <input
          className="tag-rename"
          value={name}
          autoFocus
          spellCheck={false}
          aria-label={t("app.tags.rename")}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void save(true);
            } else if (e.key === "Escape") {
              e.preventDefault();
              closeRename();
            }
          }}
          onBlur={() => void save(false)}
        />
        {invalid ? (
          <div className="tag-hint error-text">{t("app.tags.noComma")}</div>
        ) : merges ? (
          <div className="tag-hint">{t("app.tags.mergeHint", { tag: target })}</div>
        ) : null}
      </div>
    );
  }
  return (
    <div
      ref={row}
      className={`tag-row${menu ? " menu-open" : ""}`}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(true);
      }}
    >
      <button className={active ? "active" : ""} onClick={onOpen} onDoubleClick={startRename}>
        <span className="nav-label"><NavIcon name="tag" /><span className="nav-text">{tag}</span></span> <span className="count">{count}</span>
      </button>
      <button className="tag-more" title={t("app.tags.manage")} aria-label={t("app.tags.manage")} aria-haspopup="menu" onClick={() => setMenu(!menu)}>
        ⋯
      </button>
      {menu && (
        <div className="menu tag-menu" role="menu">
          <button role="menuitem" onClick={startRename}>
            {t("app.tags.rename")}
          </button>
          <button role="menuitem" className="danger" onClick={() => void remove()}>
            {t("app.tags.delete")}
          </button>
        </div>
      )}
    </div>
  );
}

// Website icons, fetched once per URL and kept for this unlocked session. The Rust side
// caches them inside the encrypted vault, so this only saves round trips.
const siteIcons = new Map<string, Promise<string | null>>();
let siteIconEpoch = 0;
const siteIconListeners = new Set<() => void>();
function clearSiteIcons() {
  siteIcons.clear();
  siteIconEpoch++;
  siteIconListeners.forEach((f) => f());
}
function useSiteIcon(url: string | null | undefined): string | null {
  const epoch = useSyncExternalStore(
    (f) => {
      siteIconListeners.add(f);
      return () => siteIconListeners.delete(f);
    },
    () => siteIconEpoch,
  );
  const [icon, setIcon] = useState<{ url: string; src: string | null } | null>(null);
  useEffect(() => {
    const u = url?.trim();
    if (!u) return;
    let p = siteIcons.get(u);
    if (!p) {
      p = api.siteIcon(u).catch(() => null);
      siteIcons.set(u, p);
    }
    let alive = true;
    p.then((src) => alive && setIcon({ url: u, src }));
    return () => {
      alive = false;
    };
  }, [url, epoch]);
  return icon && icon.url === url?.trim() ? icon.src : null;
}

function Avatar({ title, kind, url, cardBrand }: { title: string; kind: ItemKind; url?: string | null; cardBrand?: string | null }) {
  const site = useSiteIcon(kind === "login" ? url : null);
  const [broken, setBroken] = useState<string | null>(null);
  if (site && broken !== site) {
    return (
      <div className="avatar site">
        <img src={site} alt="" onError={() => setBroken(site)} />
      </div>
    );
  }
  if (kind === "card") {
    return (
      <div className="avatar art">
        <CardArt brand={cardBrand} />
      </div>
    );
  }
  if (kind !== "login") {
    const KindIcon = kindIcon[kind];
    return (
      <div className={`avatar kind-${kind}`}>
        <KindIcon size={18} />
      </div>
    );
  }
  const letter = (title.trim()[0] ?? "?").toUpperCase();
  let h = 0;
  for (const c of title) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <div className="avatar" style={{ background: `hsl(${h} 55% 45%)` }}>
      {letter}
    </div>
  );
}

// ---------- item view ----------

function CopyRow({
  label,
  value,
  secret,
  onCopy,
  extra,
  oneLine,
}: {
  label: string;
  value: string;
  secret?: boolean;
  onCopy: () => void;
  extra?: React.ReactNode;
  /** Long values (URLs) stay on one line, cut with …; the full text shows on hover. */
  oneLine?: boolean;
}) {
  const [shown, setShown] = useState(false);
  if (!value) return null;
  return (
    <div className="field-row">
      <div className="field-label">{label}</div>
      <div
        className={`field-value ${secret && !shown ? "masked" : ""} ${secret ? "mono" : ""} ${oneLine ? "one-line" : ""}`}
        title={oneLine ? value : undefined}
      >
        {secret && !shown ? "••••••••••••" : value}
      </div>
      <div className="field-actions">
        {extra}
        {secret && (
          <RevealButton shown={shown} onClick={() => setShown(!shown)} />
        )}
        <button className="small" onClick={onCopy}>
          {t("app.btn.copy")}
        </button>
      </div>
    </div>
  );
}

/** Show/hide toggle for a secret: an eye icon, with the word as tooltip and label. */
function RevealButton({ shown, onClick }: { shown: boolean; onClick: () => void }) {
  const label = shown ? t("app.btn.hide") : t("app.btn.show");
  return (
    <button type="button" className="small reveal" onClick={onClick} title={label} aria-label={label}>
      {shown ? <IconEyeOff size={15} /> : <IconEye size={15} />}
    </button>
  );
}

function TotpRow({ id, onCopy }: { id: string; onCopy: () => void }) {
  const [code, setCode] = useState<TotpCode | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const tick = () =>
      api
        .totp(id)
        .then((c) => alive && setCode(c))
        .catch((e) => alive && setError(errText(e)));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
  }, [id]);
  if (error) return <div className="field-row"><div className="field-label">{t("app.field.totp")}</div><div className="error-text">{error}</div></div>;
  if (!code) return null;
  const pct = (code.remaining / code.period) * 100;
  return (
    <div className="field-row">
      <div className="field-label">{t("app.field.totp")}</div>
      <div className="field-value mono totp">
        {code.code.slice(0, 3)} {code.code.slice(3)}
        <span className="ring" style={{ background: `conic-gradient(var(--accent) ${pct}%, var(--bg-3) 0)` }} />
        <span className="muted small-text">{code.remaining}s</span>
      </div>
      <div className="field-actions">
        <button className="small" onClick={onCopy}>
          {t("app.btn.copy")}
        </button>
      </div>
    </div>
  );
}

function ItemView({
  id,
  cardBrand,
  toast,
  onEdit,
  onChanged,
}: {
  id: string;
  cardBrand: string | null;
  toast: Toast;
  onEdit: (it: Item) => void;
  onChanged: (stillExists: boolean) => void;
}) {
  const [item, setItem] = useState<Item | null>(null);
  const [history, setHistory] = useState<Item[] | null>(null);
  const load = useCallback(() => api.get(id).then(setItem).catch(() => onChanged(false)), [id, onChanged]);
  useEffect(() => {
    load();
  }, [load]);
  if (!item) return null;
  const d = item.data;
  const copy = (field: string, what: string) => async () => {
    try {
      await api.copyField(id, field);
      toast(t("app.toast.copiedWhat", { what }));
    } catch (e) {
      toast(errText(e), true);
    }
  };
  const trashed = item.trashed_at != null;

  return (
    <div className="item-view">
      <div className="item-head">
        <Avatar
          title={d.title}
          kind={d.kind}
          url={d.urls[0]}
          cardBrand={cardBrand}
        />
        <div>
          <h2>{d.title || t("app.common.untitled")}</h2>
          <div className="muted">{kindLabel[d.kind]}</div>
        </div>
        <div className="spacer" />
        {!trashed && (
          <>
            <button
              className="small"
              title={d.favorite ? t("app.item.unfavorite") : t("app.nav.favorites")}
              onClick={async () => {
                await api.update(id, { ...d, favorite: !d.favorite });
                load();
                onChanged(true);
              }}
            >
              {d.favorite ? "★" : "☆"}
            </button>
            <button className="small" onClick={() => onEdit(item)}>
              {t("app.btn.edit")}
            </button>
          </>
        )}
      </div>

      <div className="fields">
        <CopyRow label={t("app.field.username")} value={d.username} onCopy={copy("username", t("app.field.username"))} />
        <CopyRow label={t("app.field.password")} value={d.password} secret onCopy={copy("password", t("app.field.password"))} />
        {d.totp && <TotpRow id={id} onCopy={copy("totp", t("app.field.totp"))} />}
        {d.urls.map((u, i) => (
          <CopyRow
            key={i}
            label={i === 0 ? t("app.field.url") : ""}
            value={u}
            oneLine
            onCopy={() => {
              api.copyText(u);
              toast(t("app.toast.copiedUrl"));
            }}
            extra={
              <button className="small" onClick={() => openUrl(/^https?:\/\//i.test(u) ? u : `https://${u}`)}>
                {t("app.btn.open")}
              </button>
            }
          />
        ))}
        {shownFields(d).map(({ f, name, part }, i) => (
          <CopyRow
            key={i}
            label={fieldLabel[name] ?? f.name}
            value={name === "expiry" && d.kind === "card" ? formatExpiry(f.value) : name === "number" && d.kind === "card" ? groupDigits(f.value) : f.value}
            secret={f.secret}
            onCopy={
              part
                ? () => {
                    api.copyText(f.value);
                    toast(t("app.toast.copiedWhat", { what: fieldLabel[name] ?? name }));
                  }
                : copy(f.name, fieldLabel[name] ?? f.name)
            }
          />
        ))}
        {d.notes && (
          <div className="field-row notes">
            <div className="field-label">{t("app.field.notes")}</div>
            <div className="field-value pre">{d.notes}</div>
          </div>
        )}
        {d.tags.length > 0 && (
          <div className="field-row">
            <div className="field-label">{t("app.nav.tags")}</div>
            <div className="field-value">
              {d.tags.map((tag) => (
                <span className="tag" key={tag}>
                  {tag}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="meta muted">
        {t("app.item.meta", { updated: fmtTime(item.updated_at), created: fmtTime(item.created_at) })}
        {item.password_changed_at && <> · {t("app.item.pwChanged", { time: fmtTime(item.password_changed_at) })}</>}
      </div>

      <div className="row actions">
        {trashed ? (
          <>
            <button
              onClick={async () => {
                await api.restore(id);
                toast(t("app.toast.restored"));
                onChanged(false);
              }}
            >
              {t("app.btn.restore")}
            </button>
            <button
              className="danger"
              onClick={async () => {
                if (!window.confirm(t("app.item.confirmPurge"))) return;
                await api.purge(id);
                toast(t("app.toast.purged"));
                onChanged(false);
              }}
            >
              {t("app.btn.purge")}
            </button>
          </>
        ) : (
          <>
            <button onClick={async () => setHistory(history ? null : await api.history(id))}>
              {history ? t("app.item.hideHistory") : t("app.item.history")}
            </button>
            <button
              className="danger"
              onClick={async () => {
                await api.trash(id);
                toast(t("app.toast.trashed"));
                onChanged(false);
              }}
            >
              {t("app.btn.delete")}
            </button>
          </>
        )}
      </div>

      {history && (
        <div className="history">
          {history.length === 0 && <div className="muted">{t("app.item.noHistory")}</div>}
          {history.map((h, i) => (
            <div className="history-row" key={i}>
              <span className="muted">{fmtTime(h.updated_at)}</span>
              <span>{h.data.title}</span>
              <span className="mono">{h.data.username}</span>
              <button
                className="small"
                onClick={() => {
                  api.copyText(h.data.password);
                  toast(t("app.toast.copiedOldPw"));
                }}
              >
                {t("app.item.copyOldPw")}
              </button>
              <button
                className="small"
                onClick={async () => {
                  await api.update(id, h.data);
                  toast(t("app.toast.restoredVersion"));
                  setHistory(null);
                  load();
                  onChanged(true);
                }}
              >
                {t("app.item.restoreVersion")}
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- editor ----------

const GEN_KEY = "generatorOptions";
const GEN_DEFAULTS: PasswordOptions = {
  length: 20,
  lowercase: true,
  uppercase: true,
  digits: true,
  symbols: true,
  avoid_ambiguous: true,
  symbol_set: "",
  exclude: "",
};

function Generator({ onUse }: { onUse: (pw: string) => void }) {
  const [mode, setMode] = useState<"chars" | "words">("chars");
  const [opts, setOptsState] = useState<PasswordOptions>(() => {
    try {
      return { ...GEN_DEFAULTS, ...JSON.parse(localStorage.getItem(GEN_KEY) ?? "{}") };
    } catch {
      return GEN_DEFAULTS;
    }
  });
  const setOpts = (o: PasswordOptions) => {
    setOptsState(o);
    localStorage.setItem(GEN_KEY, JSON.stringify(o));
  };
  const [words, setWords] = useState(4);
  const [value, setValue] = useState("");
  const regen = useCallback(async () => {
    try {
      setValue(mode === "chars" ? await api.generatePassword(opts) : await api.generatePassphrase(words, "-"));
    } catch (e) {
      setValue("");
    }
  }, [mode, opts, words]);
  useEffect(() => {
    regen();
  }, [regen]);
  const toggle = (k: "lowercase" | "uppercase" | "digits" | "symbols" | "avoid_ambiguous") => setOpts({ ...opts, [k]: !opts[k] });
  return (
    <div className="generator">
      <div className="gen-value mono">{value}</div>
      <div className="row">
        <label className="check">
          <input type="radio" checked={mode === "chars"} onChange={() => setMode("chars")} /> {t("app.gen.chars")}
        </label>
        <label className="check">
          <input type="radio" checked={mode === "words"} onChange={() => setMode("words")} /> {t("app.gen.words")}
        </label>
      </div>
      {mode === "chars" ? (
        <>
          <label className="slider">
            {t("app.gen.length", { n: opts.length })}
            <input type="range" min={8} max={64} value={opts.length} onChange={(e) => setOpts({ ...opts, length: +e.target.value })} />
          </label>
          <div className="row wrap">
            {(
              [
                ["uppercase", t("app.gen.upper")],
                ["lowercase", t("app.gen.lower")],
                ["digits", t("app.gen.digits")],
                ["symbols", t("app.gen.symbols")],
                ["avoid_ambiguous", t("app.gen.avoidAmbiguous")],
              ] as const
            ).map(([k, l]) => (
              <label className="check" key={k}>
                <input type="checkbox" checked={opts[k]} onChange={() => toggle(k)} /> {l}
              </label>
            ))}
          </div>
          <label className="gen-text">
            {t("app.gen.symbolSet")}
            <input
              className="mono"
              value={opts.symbol_set}
              disabled={!opts.symbols}
              placeholder={t("app.gen.symbolDefault")}
              spellCheck={false}
              onChange={(e) => setOpts({ ...opts, symbol_set: e.target.value })}
            />
          </label>
          <label className="gen-text">
            {t("app.gen.exclude")}
            <input
              className="mono"
              value={opts.exclude}
              placeholder={t("app.gen.excludeExample")}
              spellCheck={false}
              onChange={(e) => setOpts({ ...opts, exclude: e.target.value })}
            />
          </label>
        </>
      ) : (
        <label className="slider">
          {t("app.gen.wordCount", { n: words })}
          <input type="range" min={3} max={8} value={words} onChange={(e) => setWords(+e.target.value)} />
        </label>
      )}
      <div className="row">
        <button type="button" onClick={regen}>
          {t("app.gen.regen")}
        </button>
        <button type="button" className="primary" onClick={() => onUse(value)} disabled={!value}>
          {t("app.gen.use")}
        </button>
      </div>
    </div>
  );
}

/**
 * Fields as the detail view shows them: cards and identities in their fixed order under our labels (imported
 * 号码 / 持卡人姓名 show as 卡号 / 持卡人), empty ones and the stated card network left out. `f.name` stays the
 * stored name, which copying looks up.
 */
function shownFields(d: ItemData): { f: Field; name: string; part?: boolean }[] {
  const fixed: readonly string[] = d.kind === "card" ? CARD_FIELDS : d.kind === "identity" ? IDENTITY_FIELDS : [];
  const list: { f: Field; name: string; part?: boolean }[] = d.fields.flatMap((f) => {
    const name = canonicalField(d.kind, f.name);
    // A 1Password address is stored as JSON: show its parts (copied one by one, not as JSON).
    if (d.kind === "identity" && name === "address" && f.value.trim().startsWith("{")) {
      try {
        const o = JSON.parse(f.value) as Record<string, string>;
        const parts: [string, string | undefined][] = [["country", o.country], ["province", o.state], ["city", o.city], ["address", o.street], ["postal_code", o.zip]];
        return parts.filter(([, v]) => v).map(([n, v]) => ({ f: { name: n, value: String(v), secret: false }, name: n, part: true }));
      } catch {
        /* shown as stored */
      }
    }
    return [{ f, name }];
  });
  if (!fixed.length) return list;
  // As in the editor: a 3-digit "PIN" on a card without a CVV is the CVV.
  if (d.kind === "card" && !list.some((x) => x.name === "cvv" && x.f.value)) {
    const pin = list.find((x) => x.name === "pin" && /^\d{3}$/.test(x.f.value.trim()));
    if (pin) pin.name = "cvv";
  }
  const rank = (n: string) => (fixed.includes(n) ? fixed.indexOf(n) : fixed.length);
  return list.filter(({ f, name }) => f.value.trim() && !(d.kind === "card" && name === "brand")).sort((a, b) => rank(a.name) - rank(b.name));
}

function ItemEditor({
  initial,
  isNew,
  toast,
  onCancel,
  onSave,
}: {
  initial: ItemData;
  isNew: boolean;
  toast: Toast;
  onCancel: () => void;
  onSave: (d: ItemData) => Promise<void>;
}) {
  const [d, setD] = useState<ItemData>(() => ({
    ...initial,
    urls: initial.urls.length ? initial.urls : initial.kind === "login" ? [""] : [],
    // Cards and identities get their fixed boxes; imported labels (号码, 持卡人姓名 ...) are mapped onto them.
    fields: normalizeFields(initial.kind, initial.fields),
  }));
  const fixedNames: readonly string[] = d.kind === "card" ? CARD_FIELDS : d.kind === "identity" ? IDENTITY_FIELDS : [];
  // Each hidden box of a card / identity has its own 显示 button.
  const [shown, setShown] = useState<Set<string>>(() => new Set(isNew ? [...fixedNames] : []));
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  /**
   * Add pasted "街道：… / 城市：… / 开户行：…" text to the item: recognised lines fill their boxes, other
   * labelled lines become extra fields (an existing field with the same name is updated). Boxes the text
   * doesn't mention keep their values.
   */
  const applyPaste = (text: string) => {
    const { fields: found, extra } = parsePasted(d.kind, text);
    const names = Object.keys(found);
    if (!names.length && !extra.length) {
      // Card details pasted into an address (身份信息) item: say they belong on a card. A card itself takes
      // its mailing / billing address, so it never sends you elsewhere.
      if (d.kind === "identity" && Object.keys(parseLabeledText("card", text)).length) return toast(t("app.editor.pasteIsCard"), true);
      return toast(t("app.editor.pasteNone"), true);
    }
    setD((p) => {
      let fields = p.fields.map((f) => (found[f.name] != null ? { ...f, value: found[f.name] } : f));
      for (const [label, value] of extra) {
        const i = fields.findIndex((f) => f.name.trim() === label);
        if (i >= 0) fields = fields.map((f, j) => (j === i ? { ...f, value } : f));
        else fields = [...fields.filter((f) => f.name.trim() || f.value.trim()), { name: label, value, secret: false }];
      }
      // A new card with no title yet: name it after the card, e.g. "Visa 1111".
      const num = found.number ?? "";
      const title = !p.title.trim() && p.kind === "card" && num.length >= 4 ? `${cardBrandOf(num) ?? kindLabel.card} ${num.slice(-4)}` : p.title;
      return { ...p, title, fields };
    });
    setShown((p) => new Set([...p, ...names]));
    toast(t("app.editor.pasteDone", { n: names.length + extra.length }));
    setPasteText("");
    setPasteOpen(false);
  };
  const toggleShown = (name: string) => setShown((p) => (p.has(name) ? new Set([...p].filter((x) => x !== name)) : new Set([...p, name])));
  const isFixed = (f: Field) => fixedNames.includes(f.name) || (d.kind === "card" && f.name === "brand");
  const [showPw, setShowPw] = useState(isNew);
  const [gen, setGen] = useState(false);
  const [tagText, setTagText] = useState(initial.tags.join(", "));
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof ItemData>(k: K, v: ItemData[K]) => setD((p) => ({ ...p, [k]: v }));
  const setField = (i: number, patch: Partial<Field>) =>
    setD((p) => ({ ...p, fields: p.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!d.title.trim() && !d.urls[0]) return toast(t("app.editor.needTitle"), true);
    setBusy(true);
    try {
      await onSave({ ...d, fields: compactFields(d.kind, d.fields), tags: tagText.split(/[,，]/).map((s) => s.trim()).filter(Boolean) });
    } catch (err) {
      toast(errText(err), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="editor" onSubmit={submit}>
      <h2>{isNew ? t("app.editor.new", { kind: kindLabel[d.kind] }) : t("app.btn.edit")}</h2>
      <label>
        {t("app.editor.title")}
        <input value={d.title} onChange={(e) => set("title", e.target.value)} autoFocus placeholder={d.kind === "login" ? t("app.editor.titlePlaceholder") : ""} />
      </label>
      {fixedNames.length > 0 && (
        <div className="paste-parse">
          <button type="button" className="link" onClick={() => setPasteOpen(!pasteOpen)}>
            {t("app.editor.pasteParse")}
          </button>
          {pasteOpen && (
            <>
              <textarea
                rows={6}
                value={pasteText}
                placeholder={t(d.kind === "card" ? "app.editor.pastePlaceholderCard" : "app.editor.pastePlaceholder")}
                onChange={(e) => setPasteText(e.target.value)}
                // Pasting is the whole point: fill right away.
                onPaste={(e) => {
                  const text = e.clipboardData.getData("text");
                  if (text.trim()) {
                    e.preventDefault();
                    applyPaste(text);
                  }
                }}
                autoFocus
              />
              <button type="button" className="small" onClick={() => applyPaste(pasteText)} disabled={!pasteText.trim()}>
                {t("app.editor.pasteApply")}
              </button>
            </>
          )}
        </div>
      )}
      {d.kind === "login" && (
        <>
          <label>
            {t("app.field.username")}
            <input value={d.username} onChange={(e) => set("username", e.target.value)} autoComplete="off" />
          </label>
          <label>
            {t("app.field.password")}
            <div className="input-row">
              <input
                className="mono"
                type={showPw ? "text" : "password"}
                value={d.password}
                onChange={(e) => set("password", e.target.value)}
                autoComplete="new-password"
              />
              <RevealButton shown={showPw} onClick={() => setShowPw(!showPw)} />
              <button type="button" className="small" onClick={() => setGen(!gen)}>
                {t("app.btn.generate")}
              </button>
            </div>
          </label>
          <StrengthBar password={d.password} />
          {gen && (
            <Generator
              onUse={(pw) => {
                set("password", pw);
                setShowPw(true);
                setGen(false);
              }}
            />
          )}
          {d.urls.map((u, i) => (
            <label key={i}>
              {i === 0 ? t("app.field.url") : t("app.editor.urlN", { n: i + 1 })}
              <div className="input-row">
                <input
                  value={u}
                  onChange={(e) => set("urls", d.urls.map((x, j) => (j === i ? e.target.value : x)))}
                  placeholder="https://"
                />
                {d.urls.length > 1 && (
                  <button type="button" className="small" onClick={() => set("urls", d.urls.filter((_, j) => j !== i))}>
                    {t("app.btn.delete")}
                  </button>
                )}
              </div>
            </label>
          ))}
          <button type="button" className="link" onClick={() => set("urls", [...d.urls, ""])}>
            {t("app.editor.addUrl")}
          </button>
          <label>
            {t("app.editor.totp")}
            <input
              className="mono"
              value={d.totp}
              onChange={(e) => set("totp", e.target.value)}
              placeholder={t("app.editor.totpPlaceholder")}
            />
          </label>
        </>
      )}
      {d.fields.map((f, i) =>
        fixedNames.includes(f.name) ? (
          <label key={i}>
            {d.kind === "card" && f.name === BILLING_FIELDS[0] && <div className="small-text muted section-title">{t("common.billingAddress")}</div>}
            {fieldLabel[f.name] ?? f.name}
            <div className="input-row">
              <input
                className={f.secret || f.name === "expiry" ? "mono" : ""}
                type={f.secret && !shown.has(f.name) ? "password" : "text"}
                value={f.name === "number" && (shown.has(f.name) || !f.secret) ? groupDigits(f.value) : f.value}
                placeholder={f.name === "expiry" ? "MM/YY" : ""}
                inputMode={["number", "cvv", "pin", "postal_code"].includes(f.name) ? "numeric" : undefined}
                onChange={(e) => setField(i, { value: f.name === "number" ? e.target.value.replace(/[^\d]/g, "") : e.target.value })}
                onBlur={f.name === "expiry" ? (e) => setField(i, { value: formatExpiry(e.target.value) }) : undefined}
                autoComplete="off"
              />
              {f.secret && (
                <RevealButton shown={shown.has(f.name)} onClick={() => toggleShown(f.name)} />
              )}
              {f.name === "number" && cardBrandOf(f.value) && <span className="small-text muted">{cardBrandOf(f.value)}</span>}
            </div>
          </label>
        ) : null,
      )}
      {fixedNames.length > 0 && <div className="small-text muted">{t("common.otherFields")}</div>}
      {d.fields.map((f, i) =>
        isFixed(f) ? null : (
        <label key={i}>
          {fieldLabel[f.name] ?? (
            <input className="field-name" value={f.name} placeholder={t("app.editor.fieldName")} onChange={(e) => setField(i, { name: e.target.value })} />
          )}
          <div className="input-row">
            <input
              className={f.secret ? "mono" : ""}
              type={f.secret && !showPw ? "password" : "text"}
              value={f.value}
              onChange={(e) => setField(i, { value: e.target.value })}
              autoComplete="off"
            />
            <label className="check small-text">
              <input type="checkbox" checked={f.secret} onChange={(e) => setField(i, { secret: e.target.checked })} />
              {t("app.editor.secret")}
            </label>
            <button type="button" className="small" onClick={() => set("fields", d.fields.filter((_, j) => j !== i))}>
              {t("app.btn.delete")}
            </button>
          </div>
        </label>
        ),
      )}
      <button type="button" className="link" onClick={() => set("fields", [...d.fields, { name: "", value: "", secret: false }])}>
        {t("app.editor.addField")}
      </button>
      <label>
        {t("app.field.notes")}
        <textarea rows={d.kind === "note" ? 10 : 3} value={d.notes} onChange={(e) => set("notes", e.target.value)} />
      </label>
      <label>
        {t("app.editor.tags")}
        <input value={tagText} onChange={(e) => setTagText(e.target.value)} placeholder={t("app.editor.tagsPlaceholder")} />
      </label>
      <label className="check">
        <input type="checkbox" checked={d.favorite} onChange={(e) => set("favorite", e.target.checked)} /> {t("app.editor.favorite")}
      </label>
      <div className="row actions">
        <button type="button" onClick={onCancel}>
          {t("app.btn.cancel")}
        </button>
        <button className="primary" disabled={busy}>
          {t("app.btn.save")}
        </button>
      </div>
    </form>
  );
}

// ---------- audit ----------

function issueLabel(k: Issue) {
  return t({ weak: "app.audit.weak", reused: "app.audit.reused", insecure_url: "app.audit.insecureUrl" }[k]);
}

function AuditView({ onOpen }: { onOpen: (id: string) => void }) {
  const [r, setR] = useState<AuditReport | null>(null);
  const [only, setOnly] = useState<Issue | null>(null);
  useEffect(() => {
    api.audit().then(setR);
  }, []);
  const entries = useMemo(() => (r ? r.entries.filter((e) => !only || e.issues.includes(only)) : []), [r, only]);
  if (!r) return null;
  return (
    <div className="audit">
      <h2>{t("app.nav.audit")}</h2>
      <p className="muted">{t("app.audit.intro")}</p>
      <div className="tiles">
        {(["weak", "reused", "insecure_url"] as Issue[]).map((k) => (
          <button key={k} className={`tile ${only === k ? "active" : ""}`} onClick={() => setOnly(only === k ? null : k)}>
            <div className={`tile-num ${r[k] ? "bad" : "good"}`}>{r[k]}</div>
            <div>{issueLabel(k)}</div>
          </button>
        ))}
      </div>
      {entries.length === 0 ? (
        <div className="placeholder">{t("app.audit.none")}</div>
      ) : (
        <ul className="audit-list">
          {entries.map((e) => (
            <li key={e.id} onClick={() => onOpen(e.id)}>
              <span>{e.title || t("app.common.untitled")}</span>
              <span>
                {e.issues.map((i) => (
                  <span className={`tag ${i}`} key={i}>
                    {issueLabel(i)}
                  </span>
                ))}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ---------- settings ----------

/** Minutes → a label for the auto-lock choices, e.g. 60 → "1 小时", 1440 → "1 天", 0 → "从不自动锁定". */
function autoLockLabel(m: number) {
  if (m === 0) return t("app.lock.never");
  if (m % 1440 === 0) return m / 1440 === 1 ? t("app.lock.oneDay") : t("app.lock.days", { n: m / 1440 });
  if (m % 60 === 0) return m / 60 === 1 ? t("app.lock.oneHour") : t("app.lock.hours", { n: m / 60 });
  return t("app.lock.minutes", { n: m });
}
const AUTO_LOCK_CHOICES = [1, 5, 10, 15, 30, 60, 120, 240, 480, 1440, 0];

function cliExamples() {
  return [
    "100pass list                              # " + t("app.cli.exList"),
    "100pass get github.com                   # " + t("app.cli.exGet"),
    "100pass get GitHub --field password      # " + t("app.cli.exPassword"),
    "100pass read 100pass://GitHub/username   # " + t("app.cli.exRead"),
    "100pass totp GitHub                      # " + t("app.cli.exTotp"),
    `DB_PASS=100pass://${t("app.cli.exDbItem")}/password 100pass run -- ./deploy.sh`,
    "                                         # " + t("app.cli.exEnv"),
  ].join("\n");
}

function cliAiHint() {
  return [
    t("app.cli.hint1"),
    t("app.cli.hint2"),
    t("app.cli.hint3"),
    t("app.cli.hint4"),
    t("app.cli.hint5"),
  ].join("\n");
}

function CliSection({ toast }: { toast: Toast }) {
  const [installed, setInstalled] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.cliInstalled().then(setInstalled).catch(() => setInstalled(null));
  }, []);
  const install = async () => {
    setBusy(true);
    try {
      const where = await api.installCli();
      setInstalled(where);
      toast(t("app.toast.cliInstalled", { where }));
    } catch (e) {
      toast(errText(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <h3 className="with-icon">
        <span className="cli-badge">&gt;_</span>{t("app.cli.title")}
      </h3>
      <p className="muted">
        {t("app.cli.intro1")}<code>100pass</code>{t("app.cli.intro2")}
      </p>
      <div className="input-row">
        <button onClick={install} disabled={busy}>
          {installed ? t("app.cli.reinstall") : t("app.cli.install")}
        </button>
        {installed && <span className="muted small-text">{t("app.cli.installed", { where: installed })}</span>}
      </div>
      <pre className="code-block">{cliExamples()}</pre>
      <p className="muted small-text">{t("app.cli.aiNote")}</p>
      <pre className="code-block">{cliAiHint()}</pre>
      <button
        className="small"
        onClick={() =>
          navigator.clipboard.writeText(cliAiHint()).then(
            () => toast(t("app.toast.copied")),
            () => toast(t("app.toast.copyFailed"), true),
          )
        }
      >
        {t("app.cli.copyHint")}
      </button>
    </section>
  );
}

const IS_MAC = navigator.userAgent.includes("Mac");

/** localStorage: the version the user skipped (跳过此版本). Key name kept from earlier versions. */
const SKIP_UPDATE_KEY = "update-dismissed";
/** Window event: the update state changed (manual check), the card should read it again. */
const UPDATE_REFRESH = "pass100:update-refresh";
/** Version closed with × in this run of the app (shown again after a restart). */
let updateLater = "";

/** Manual check (menu, settings): a newer version is shown even if it was skipped before. */
async function checkUpdateNow(toast: Toast): Promise<UpdateState | null> {
  try {
    const r = await api.checkUpdate();
    if (r.available) {
      if (localStorage.getItem(SKIP_UPDATE_KEY) === r.latest) localStorage.removeItem(SKIP_UPDATE_KEY);
      updateLater = "";
      toast(t("app.toast.updateAvailable", { version: r.latest }));
    } else {
      toast(t("app.toast.upToDate", { version: r.current }));
    }
    window.dispatchEvent(new Event(UPDATE_REFRESH));
    return r;
  } catch (e) {
    toast(errText(e), true);
    return null;
  }
}

/** Sidebar card when the official site lists a newer version: what changed, download for this
 *  computer, release notes, skip this version. The Rust side checks 15 s after start, then every 12 h. */
function UpdateCard() {
  const lang = useLang();
  const [u, setU] = useState<UpdateState | null>(null);
  const [, redraw] = useState(0);
  useEffect(() => {
    // Notes and links are worded for the interface language: read again when it changes.
    const load = () => api.getUpdate().then(setU).catch(() => undefined);
    load();
    const un = listen("update-available", load);
    window.addEventListener(UPDATE_REFRESH, load);
    return () => {
      un.then((f) => f());
      window.removeEventListener(UPDATE_REFRESH, load);
    };
  }, [lang]);
  if (!u?.available || updateLater === u.latest || localStorage.getItem(SKIP_UPDATE_KEY) === u.latest) return null;
  const hide = (skip: boolean) => {
    if (skip) localStorage.setItem(SKIP_UPDATE_KEY, u.latest);
    else updateLater = u.latest;
    redraw((n) => n + 1);
  };
  return (
    <div className="update-card" role="status">
      <button className="update-close" title={t("app.update.later")} aria-label={t("app.update.later")} onClick={() => hide(false)}>
        ×
      </button>
      <div className="update-title">
        <span className="update-dot" aria-hidden="true" />
        {t("app.update.available", { version: u.latest })}
      </div>
      {u.notes.length > 0 && (
        <ul className="update-notes">
          {u.notes.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      <button className="primary small update-download" onClick={() => openUrl(u.download_url)}>
        {t("app.update.downloadUpdate")}
      </button>
      <div className="update-links">
        <button className="link" onClick={() => openUrl(u.page_url)}>{t("app.update.whatsNew")}</button>
        <button className="link muted" onClick={() => hide(true)}>{t("app.update.skip")}</button>
      </div>
    </div>
  );
}

function UpdateSection({ toast }: { toast: Toast }) {
  const [prefs, setPrefs] = useState<Settings | null>(null);
  const [st, setSt] = useState<UpdateState | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.getSettings().then(setPrefs).catch(() => undefined);
    api.getUpdate().then(setSt).catch(() => undefined);
  }, []);
  if (!prefs) return null;
  const toggle = async (on: boolean) => {
    try {
      const next = { ...(await api.getSettings()), check_updates: on };
      setPrefs(next);
      await api.setSettings(next);
    } catch (e) {
      toast(errText(e), true);
    }
  };
  const checkNow = async () => {
    setBusy(true);
    const r = await checkUpdateNow(toast);
    if (r) setSt(r);
    setBusy(false);
  };
  return (
    <section>
      <h3>{t("app.update.title")}</h3>
      <label className="check">
        <input type="checkbox" checked={prefs.check_updates} onChange={(e) => toggle(e.target.checked)} />
        {t("app.update.remind")}
      </label>
      <div className="row">
        <button className="small" disabled={busy} onClick={checkNow}>{busy ? t("app.update.checking") : t("app.update.check")}</button>
        {st?.available && (
          <button className="small primary" onClick={() => openUrl(st.download_url)}>{t("app.update.downloadVersion", { version: st.latest })}</button>
        )}
      </div>
      <p className="muted small-text">{t("app.update.note")}</p>
    </section>
  );
}

function StartupSection({ toast }: { toast: Toast }) {
  const [on, setOn] = useState<boolean | null>(null);
  const [icons, setIcons] = useState<{ dock: boolean; tray: boolean } | null>(null);
  useEffect(() => {
    api.autostartEnabled().then(setOn).catch(() => setOn(false));
    api.getSettings().then((s) => setIcons({ dock: s.show_dock_icon, tray: s.show_tray_icon })).catch(() => undefined);
  }, []);
  if (on === null) return null;
  const where = IS_MAC ? t("app.where.menuBar") : t("app.where.tray");
  const setIcon = async (patch: { show_dock_icon?: boolean; show_tray_icon?: boolean }) => {
    try {
      // Re-read first so this never overwrites a change made in another section.
      const next = { ...(await api.getSettings()), ...patch };
      await api.setSettings(next);
      setIcons({ dock: next.show_dock_icon, tray: next.show_tray_icon });
    } catch (e) {
      toast(errText(e), true);
    }
  };
  const toggle = async (next: boolean) => {
    setOn(next);
    try {
      await api.setAutostart(next);
    } catch (e) {
      toast(errText(e), true);
      api.autostartEnabled().then(setOn).catch(() => undefined);
    }
  };
  return (
    <section>
      <h3>{t("app.startup.title")}</h3>
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => toggle(e.target.checked)} />
        {t("app.startup.login")}
      </label>
      <p className="muted small-text">{t("app.startup.loginNote", { where })}</p>
      {icons && (
        <>
          {IS_MAC && (
            <label className="check">
              <input type="checkbox" checked={icons.dock} disabled={icons.dock && !icons.tray} onChange={(e) => setIcon({ show_dock_icon: e.target.checked })} />
              {t("app.startup.dock")}
            </label>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={icons.tray}
              disabled={IS_MAC && icons.tray && !icons.dock}
              onChange={(e) => setIcon({ show_tray_icon: e.target.checked })}
            />
            {t("app.startup.showIn", { where })}
          </label>
          <p className="muted small-text">
            {IS_MAC ? t("app.startup.noteMac") : t("app.startup.noteWin")}
          </p>
        </>
      )}
    </section>
  );
}

function SiteIconSection({ toast }: { toast: Toast }) {
  const [prefs, setPrefs] = useState<Settings | null>(null);
  useEffect(() => {
    api.getSettings().then(setPrefs).catch(() => undefined);
  }, []);
  if (!prefs) return null;
  const toggle = async (on: boolean) => {
    // Re-read first so this never overwrites a change made in the auto-lock section.
    try {
      const next = { ...(await api.getSettings()), show_site_icons: on };
      setPrefs(next);
      await api.setSettings(next);
      clearSiteIcons();
    } catch (e) {
      toast(errText(e), true);
    }
  };
  return (
    <section>
      <h3>{t("app.siteIcon.title")}</h3>
      <label className="check">
        <input type="checkbox" checked={prefs.show_site_icons} onChange={(e) => toggle(e.target.checked)} />
        {t("app.siteIcon.show")}
      </label>
      <p className="muted small-text">{t("app.siteIcon.note")}</p>
    </section>
  );
}

/** 界面大小: 小 / 标准 / 大, also ⌘+ / ⌘- / ⌘0. */
function UiScaleSection() {
  const scale = useUiScale();
  return (
    <section className="setting-line">
      <div>
        <h3>{t("app.uiScale.title")}</h3>
        <p className="muted">{t("app.uiScale.hint")}</p>
      </div>
      <div className="seg" role="radiogroup">
        {UI_SCALES.map((s) => (
          <button key={s} type="button" role="radio" aria-checked={scale === s} className={scale === s ? "on" : ""} onClick={() => setUiScale(s)}>
            {t(`app.uiScale.${s}`)}
          </button>
        ))}
      </div>
    </section>
  );
}

function LanguageSection({ toast }: { toast: Toast }) {
  const [prefs, setPrefs] = useState<Settings | null>(null);
  useEffect(() => {
    api.getSettings().then(setPrefs).catch(() => undefined);
  }, []);
  if (!prefs) return null;
  const choose = async (language: string) => {
    try {
      // Re-read first so this never overwrites a change made in another section.
      const next = { ...(await api.getSettings()), language };
      await api.setSettings(next);
      setPrefs(next);
      // The Rust side resolves "auto" against the system language; use its answer.
      setLang((await api.uiLanguage()) as Lang);
    } catch (e) {
      toast(errText(e), true);
    }
  };
  return (
    <section>
      <h3>{t("app.lang.title")}</h3>
      <select value={prefs.language || "auto"} onChange={(e) => choose(e.target.value)}>
        <option value="auto">{t("app.lang.auto")}</option>
        {LANGS.map((l) => (
          <option key={l} value={l}>
            {LANG_NAMES[l]}
          </option>
        ))}
      </select>
    </section>
  );
}

function AutoLockSection({ toast, status }: { toast: Toast; status: Status }) {
  const [prefs, setPrefs] = useState<Settings | null>(null);
  const bioOk = status.biometric_available;
  useEffect(() => {
    api.getSettings().then(setPrefs).catch(() => undefined);
    // Load once; the error toast is not needed for a read that only shows defaults.
  }, []);

  const update = (patch: Partial<Settings>) => {
    if (!prefs) return;
    const next = { ...prefs, ...patch };
    setPrefs(next);
    api.setSettings(next).catch((e) => {
      toast(errText(e), true);
      api.getSettings().then(setPrefs).catch(() => undefined);
    });
  };

  if (!prefs) return null;
  return (
    <section>
      <h3>{t("app.autoLock.title")}</h3>
      <div className="input-row">
        {prefs.auto_lock_minutes !== 0 && t("app.autoLock.before")}
        <select value={prefs.auto_lock_minutes} onChange={(e) => update({ auto_lock_minutes: +e.target.value })}>
          {AUTO_LOCK_CHOICES.map((m) => (
            <option key={m} value={m}>
              {autoLockLabel(m)}
            </option>
          ))}
        </select>
        {prefs.auto_lock_minutes !== 0 && t("app.autoLock.after")}
      </div>
      {prefs.auto_lock_minutes === 0 && (
        <p className="warn">{t("app.autoLock.warnNever")}</p>
      )}
      <label className="check">
        <input type="checkbox" checked={prefs.lock_on_sleep} onChange={(e) => update({ lock_on_sleep: e.target.checked })} />
        {t("app.autoLock.onSleep")}
      </label>
      <label className="check">
        <input type="checkbox" checked={prefs.lock_on_close} onChange={(e) => update({ lock_on_close: e.target.checked })} />
        {t("app.autoLock.onClose")}
      </label>
      <p className="muted small-text">
        {t("app.autoLock.noteClose")}
      </p>
      <p className="muted small-text">
        {t("app.autoLock.noteBrowser")}
      </p>
      <label className="check">
        <input
          type="checkbox"
          checked={bioOk && prefs.biometric_unlock}
          disabled={!bioOk}
          onChange={(e) => update({ biometric_unlock: e.target.checked })}
        />
        {status.biometric_kind === "windows_hello" ? t("app.bio.settingHello") : t("app.bio.settingTouchId")}
      </label>
      <p className="muted small-text">{bioOk ? t("app.bio.note") : t("app.bio.unavailable")}</p>
    </section>
  );
}

function SettingsView({ status, toast, onImported }: { status: Status; toast: Toast; onImported: () => void }) {
  const [appVersion, setAppVersion] = useState("");
  useEffect(() => {
    getVersion().then(setAppVersion).catch(() => undefined);
  }, []);
  const [revealPw, setRevealPw] = useState("");
  const [revealed, setRevealed] = useState("");
  const [oldPw, setOldPw] = useState("");
  const [newPw, setNewPw] = useState("");
  const [newPw2, setNewPw2] = useState("");
  const [backupPw, setBackupPw] = useState("");

  const run = async (f: () => Promise<void>) => {
    try {
      await f();
    } catch (e) {
      toast(errText(e), true);
    }
  };

  return (
    <div className="settings">
      <h2>{t("app.nav.settings")}</h2>

      <LanguageSection toast={toast} />
      <UiScaleSection />

      <section>
        <h3>{t("app.browser.title")}</h3>
        <p className="muted">
          {t("app.browser.intro")}
        </p>
        <button
          onClick={() =>
            run(async () => {
              const list = await api.installBrowserIntegration();
              toast(t("app.toast.connected", { list: list.join(t("app.listSep")) }));
            })
          }
        >
          {t("app.browser.connect")}
        </button>
      </section>

      <CliSection toast={toast} />

      <ImportPanel toast={toast} onImported={onImported} />

      <section>
        <h3>{t("app.backup.title")}</h3>
        <p className="muted">{t("app.backup.intro")}</p>
        <div className="input-row">
          <input type="password" placeholder={t("app.backup.password")} value={backupPw} onChange={(e) => setBackupPw(e.target.value)} />
          <button
            disabled={backupPw.length < 8}
            onClick={() =>
              run(async () => {
                const date = new Date().toISOString().slice(0, 10);
                const path = await save({ defaultPath: t("app.backup.fileName", { date }) });
                if (!path) return;
                const n = await api.exportBackup(path, backupPw);
                toast(t("app.toast.backedUp", { n }));
              })
            }
          >
            {t("app.backup.export")}
          </button>
          <button
            disabled={backupPw.length < 8}
            onClick={() =>
              run(async () => {
                const path = await open({ multiple: false, filters: [{ name: t("app.backup.filterName"), extensions: ["json"] }] });
                if (typeof path !== "string") return;
                const r = await api.restoreBackup(path, backupPw);
                toast(t("app.toast.restoredCount", { n: r.imported }));
                onImported();
              })
            }
          >
            {t("app.backup.restore")}
          </button>
        </div>
      </section>

      <StartupSection toast={toast} />
      <AutoLockSection toast={toast} status={status} />
      <SiteIconSection toast={toast} />

      <section>
        <h3>{t("app.key.sectionTitle")}</h3>
        <p className="muted">{t("app.key.sectionIntro")}</p>
        {revealed ? (
          <>
            <div className="account-key">{revealed}</div>
            <div className="row">
              <button
                onClick={() =>
                  run(async () => {
                    const path = await save({ defaultPath: t("app.kit.fileName") });
                    if (!path) return;
                    await api.saveTextFile(path, emergencyKitText(revealed, status.email));
                    toast(t("app.toast.savedKit"));
                  })
                }
              >
                {t("app.key.saveKit")}
              </button>
              <button onClick={() => setRevealed("")}>{t("app.btn.hide")}</button>
            </div>
          </>
        ) : (
          <div className="input-row">
            <input type="password" placeholder={t("app.common.masterPassword")} value={revealPw} onChange={(e) => setRevealPw(e.target.value)} />
            <button
              disabled={!revealPw}
              onClick={() =>
                run(async () => {
                  setRevealed(await api.revealAccountKey(revealPw));
                  setRevealPw("");
                })
              }
            >
              {t("app.btn.view")}
            </button>
          </div>
        )}
      </section>

      <section>
        <h3>{t("app.password.title")}</h3>
        <div className="stack">
          <input type="password" placeholder={t("app.password.current")} value={oldPw} onChange={(e) => setOldPw(e.target.value)} />
          <input type="password" placeholder={t("app.password.new")} value={newPw} onChange={(e) => setNewPw(e.target.value)} />
          <StrengthBar password={newPw} />
          <input type="password" placeholder={t("app.password.again")} value={newPw2} onChange={(e) => setNewPw2(e.target.value)} />
          <CapsLockHint />
          <button
            disabled={!oldPw || newPw.length < 8 || newPw !== newPw2}
            onClick={() =>
              run(async () => {
                await api.changeMasterPassword(oldPw, newPw);
                setOldPw("");
                setNewPw("");
                setNewPw2("");
                toast(t("app.toast.passwordChanged"));
              })
            }
          >
            {t("app.password.submit")}
          </button>
          {newPw2 && newPw !== newPw2 && <div className="error-text">{t("app.password.mismatch")}</div>}
        </div>
      </section>

      <UpdateSection toast={toast} />

      <section>
        <h3>{t("app.about.title")}</h3>
        <p className="muted">
          {t("app.about.name")} {appVersion} · {t("app.about.author")}{" "}
          <a href="https://prompt2app.dev" onClick={(e) => { e.preventDefault(); openUrl("https://prompt2app.dev"); }}>
            prompt2app
          </a>
          {status.email && ` · ${status.email}`}
          <br />
          {t("app.about.note")}
          <br />
          {t("app.about.madeWith")}{" "}
          <a href={t("app.about.builderUrl")} onClick={(e) => { e.preventDefault(); openUrl(t("app.about.builderUrl")); }}>
            {t("app.about.tryIt")}
          </a>
        </p>
        <button className="small" onClick={() => void openFeedback()}>{t("app.feedback.button")}</button>
      </section>
    </div>
  );
}
