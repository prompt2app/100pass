import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { open, save } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ImportPanel } from "./ImportPanel";
import {
  CardArt,
  IconCard,
  IconIdentity,
  IconKey,
  IconLock,
  IconNote,
  NavIcon,
} from "./icons";
import {
  api,
  AuditReport,
  emptyItem,
  Field,
  fieldLabel,
  Issue,
  Item,
  ItemData,
  ItemKind,
  ItemSummary,
  kindLabel,
  Latest,
  ListFilter,
  PasswordOptions,
  Settings,
  Status,
  TotpCode,
  UpdateState,
} from "./api";

// ---------- small helpers ----------

const errText = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : String(e));
const fmtTime = (ms: number) => new Date(ms).toLocaleString("zh-CN", { hour12: false });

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
    "100Pass 应急包",
    "================",
    "",
    "换电脑、重装系统时，需要下面两样东西才能登录：",
    "",
    `1. 账户密钥：${accountKey}`,
    "2. 主密码：________________________（请手写，不要存在电脑里）",
    "",
    `邮箱：${email || "（未填写）"}`,
    `生成时间：${fmtTime(Date.now())}`,
    "",
    "请打印出来放在安全的地方，打印后删除这个文件。",
    "主密码和账户密钥都丢了，数据就无法找回，任何人都帮不了你。",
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
      toast.show("闲置太久，已自动锁定");
    });
    return () => {
      un.then((f) => f());
    };
  }, [refresh, toast.show]);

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
          if (saved > 0) toast.show(`已把锁定期间浏览器里登录的 ${saved} 个账号保存到 100Pass`);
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
  const labels = ["弱", "一般", "强", "很强"];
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
    if (pw !== pw2) return setError("两次输入的主密码不一样");
    if (pw.length < 8) return setError("主密码至少 8 个字符");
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
        <h1>创建 100Pass 账户</h1>
        <p className="muted">
          主密码是唯一要记住的密码。它不会上传，也没人能帮你找回，请选一个长一点、只有你知道的句子。
        </p>
        <label>
          邮箱（可选，以后同步用）
          <input value={email} onChange={(e) => setEmail(e.target.value)} type="email" />
        </label>
        <label>
          主密码
          <input value={pw} onChange={(e) => setPw(e.target.value)} type="password" autoFocus />
        </label>
        <StrengthBar password={pw} />
        <label>
          再输一次
          <input value={pw2} onChange={(e) => setPw2(e.target.value)} type="password" />
        </label>
        {error && <div className="error-text">{error}</div>}
        <button className="primary" disabled={busy}>
          {busy ? "正在生成密钥…" : "创建"}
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
    const path = await save({ defaultPath: "100Pass-应急包.txt" });
    if (!path) return;
    await api.saveTextFile(path, emergencyKitText(accountKey, email));
    toast("已保存，打印后请删除电子版");
  };
  return (
    <div className="center">
      <div className="card auth">
        <h1>保存你的账户密钥</h1>
        <p className="muted">
          账户密钥和主密码一起保护你的数据。本机已经记住它；换电脑或重装系统时需要输入。请现在保存应急包并打印出来。
        </p>
        <div className="account-key">{accountKey}</div>
        <div className="row">
          <button onClick={saveKit}>保存应急包</button>
          <button
            onClick={() => {
              api.copyText(accountKey);
              toast("已复制，30 秒后自动清除");
            }}
          >
            复制
          </button>
        </div>
        <label className="check">
          <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
          我已经把账户密钥保存在安全的地方
        </label>
        <button className="primary" disabled={!saved} onClick={onDone}>
          开始使用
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
  return (
    <div className="center">
      <form className="card auth" onSubmit={submit}>
        <div className="lock-icon">🔒</div>
        <h1>100Pass 已锁定</h1>
        {status.email && <p className="muted">{status.email}</p>}
        {!status.has_account_key && (
          <label>
            账户密钥（在应急包上）
            <input value={key} onChange={(e) => setKey(e.target.value)} placeholder="K1XX-XXXX-…" />
          </label>
        )}
        <label>
          主密码
          <input value={pw} onChange={(e) => setPw(e.target.value)} type="password" autoFocus />
        </label>
        {error && <div className="error-text">{error}</div>}
        <button className="primary" disabled={busy || !pw}>
          {busy ? "正在解锁…" : "解锁"}
        </button>
      </form>
    </div>
  );
}

// ---------- main ----------

type View =
  | { type: "list"; filter: ListFilter; label: string }
  | { type: "audit" }
  | { type: "settings" };

const KINDS: ItemKind[] = ["login", "note", "card", "identity"];
const kindIcon = { login: IconKey, note: IconNote, card: IconCard, identity: IconIdentity };

function MainScreen({ status, toast, onLocked }: { status: Status; toast: Toast; onLocked: () => void }) {
  const [view, setView] = useState<View>({ type: "list", filter: {}, label: "全部条目" });
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<ItemSummary[]>([]);
  const [tags, setTags] = useState<[string, number][]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; data: ItemData } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const filter = view.type === "list" ? view.filter : null;
  const reload = useCallback(async () => {
    try {
      setTags(await api.tags());
      if (filter) setItems(await api.list({ ...filter, query }));
    } catch (e) {
      if (errText(e).includes("锁定")) onLocked();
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
        setEditing({ id: null, data: emptyItem("login") });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [lock]);

  const go = (v: View) => {
    setView(v);
    setSelected(null);
    setEditing(null);
  };
  const isActive = (label: string) => view.type === "list" && view.label === label;

  return (
    <div className="layout">
      <aside className="sidebar">
        <div className="brand">100Pass<span className="brand-zh">百密</span></div>
        <nav>
          <button className={isActive("全部条目") ? "active" : ""} onClick={() => go({ type: "list", filter: {}, label: "全部条目" })}>
            <span className="nav-label"><NavIcon name="all" />全部条目</span>
          </button>
          <button
            className={isActive("收藏") ? "active" : ""}
            onClick={() => go({ type: "list", filter: { favorites: true }, label: "收藏" })}
          >
            <span className="nav-label"><NavIcon name="star" />收藏</span>
          </button>
          <div className="nav-title">类型</div>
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
          {tags.length > 0 && <div className="nav-title">标签</div>}
          {tags.map(([t, n]) => (
            <button
              key={t}
              className={isActive(`#${t}`) ? "active" : ""}
              onClick={() => go({ type: "list", filter: { tag: t }, label: `#${t}` })}
            >
              <span className="nav-label"><NavIcon name="tag" /><span className="nav-text">{t}</span></span> <span className="count">{n}</span>
            </button>
          ))}
          <div className="nav-title">工具</div>
          <button className={view.type === "audit" ? "active" : ""} onClick={() => go({ type: "audit" })}>
            <span className="nav-label"><NavIcon name="audit" />密码检查</span>
          </button>
          <button
            className={isActive("回收站") ? "active" : ""}
            onClick={() => go({ type: "list", filter: { trash: true }, label: "回收站" })}
          >
            <span className="nav-label"><NavIcon name="trash" />回收站</span>
          </button>
          <button className={view.type === "settings" ? "active" : ""} onClick={() => go({ type: "settings" })}>
            <span className="nav-label"><NavIcon name="settings" />设置</span>
          </button>
        </nav>
        <UpdateBanner />
        <button className="lock-btn" onClick={lock} title="锁定（⌘L / Ctrl+L）">
          <IconLock /> 锁定
        </button>
      </aside>

      {view.type === "list" && (
        <>
          <section className="list">
            <div className="list-head">
              <input
                ref={searchRef}
                className="search"
                placeholder={`搜索${view.label}（⌘F）`}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              {!view.filter.trash && (
                <NewItemButton onPick={(k) => { setSelected(null); setEditing({ id: null, data: emptyItem(k) }); }} />
              )}
            </div>
            {view.filter.trash && items.length > 0 && (
              <button
                className="danger small block"
                onClick={async () => {
                  if (!window.confirm("永久删除回收站里的全部条目？删除后无法恢复。")) return;
                  const n = await api.emptyTrash();
                  toast(`已永久删除 ${n} 个条目`);
                  setSelected(null);
                  reload();
                }}
              >
                清空回收站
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
                      {i.title || "（无标题）"} {i.favorite && <span className="star">★</span>}
                    </div>
                    <div className="li-sub">{i.subtitle || (i.url ?? "")}</div>
                  </div>
                </li>
              ))}
              {items.length === 0 && (
                <li className="empty">{query ? "没有找到" : view.filter.trash ? "回收站是空的" : "还没有条目，点 ＋ 新建，或到「设置」导入"}</li>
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
                  toast("已保存");
                  reload();
                }}
              />
            ) : selected ? (
              <ItemView
                key={selected}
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
              <div className="placeholder">选择一个条目</div>
            )}
          </section>
        </>
      )}
      {view.type === "audit" && (
        <section className="wide">
          <AuditView
            onOpen={(id) => {
              go({ type: "list", filter: {}, label: "全部条目" });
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

function NewItemButton({ onPick }: { onPick: (k: ItemKind) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="new-btn">
      <button className="primary icon" onClick={() => setOpen(!open)} title="新建（⌘N）">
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
          <button className="small" onClick={() => setShown(!shown)}>
            {shown ? "隐藏" : "显示"}
          </button>
        )}
        <button className="small" onClick={onCopy}>
          复制
        </button>
      </div>
    </div>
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
    const t = window.setInterval(tick, 1000);
    return () => {
      alive = false;
      window.clearInterval(t);
    };
  }, [id]);
  if (error) return <div className="field-row"><div className="field-label">验证码</div><div className="error-text">{error}</div></div>;
  if (!code) return null;
  const pct = (code.remaining / code.period) * 100;
  return (
    <div className="field-row">
      <div className="field-label">验证码</div>
      <div className="field-value mono totp">
        {code.code.slice(0, 3)} {code.code.slice(3)}
        <span className="ring" style={{ background: `conic-gradient(var(--accent) ${pct}%, var(--bg-3) 0)` }} />
        <span className="muted small-text">{code.remaining}s</span>
      </div>
      <div className="field-actions">
        <button className="small" onClick={onCopy}>
          复制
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
      toast(`已复制${what}，30 秒后自动清除`);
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
          <h2>{d.title || "（无标题）"}</h2>
          <div className="muted">{kindLabel[d.kind]}</div>
        </div>
        <div className="spacer" />
        {!trashed && (
          <>
            <button
              className="small"
              title={d.favorite ? "取消收藏" : "收藏"}
              onClick={async () => {
                await api.update(id, { ...d, favorite: !d.favorite });
                load();
                onChanged(true);
              }}
            >
              {d.favorite ? "★" : "☆"}
            </button>
            <button className="small" onClick={() => onEdit(item)}>
              编辑
            </button>
          </>
        )}
      </div>

      <div className="fields">
        <CopyRow label="用户名" value={d.username} onCopy={copy("username", "用户名")} />
        <CopyRow label="密码" value={d.password} secret onCopy={copy("password", "密码")} />
        {d.totp && <TotpRow id={id} onCopy={copy("totp", "验证码")} />}
        {d.urls.map((u, i) => (
          <CopyRow
            key={i}
            label={i === 0 ? "网址" : ""}
            value={u}
            oneLine
            onCopy={() => {
              api.copyText(u);
              toast("已复制网址");
            }}
            extra={
              <button className="small" onClick={() => openUrl(/^https?:\/\//i.test(u) ? u : `https://${u}`)}>
                打开
              </button>
            }
          />
        ))}
        {d.fields.map((f, i) => (
          <CopyRow
            key={i}
            label={fieldLabel[f.name] ?? f.name}
            value={f.value}
            secret={f.secret}
            onCopy={copy(f.name, fieldLabel[f.name] ?? f.name)}
          />
        ))}
        {d.notes && (
          <div className="field-row notes">
            <div className="field-label">备注</div>
            <div className="field-value pre">{d.notes}</div>
          </div>
        )}
        {d.tags.length > 0 && (
          <div className="field-row">
            <div className="field-label">标签</div>
            <div className="field-value">
              {d.tags.map((t) => (
                <span className="tag" key={t}>
                  {t}
                </span>
              ))}
            </div>
          </div>
        )}
      </div>

      <div className="meta muted">
        修改于 {fmtTime(item.updated_at)} · 创建于 {fmtTime(item.created_at)}
        {item.password_changed_at && <> · 密码修改于 {fmtTime(item.password_changed_at)}</>}
      </div>

      <div className="row actions">
        {trashed ? (
          <>
            <button
              onClick={async () => {
                await api.restore(id);
                toast("已恢复");
                onChanged(false);
              }}
            >
              恢复
            </button>
            <button
              className="danger"
              onClick={async () => {
                if (!window.confirm("永久删除这个条目？删除后无法恢复。")) return;
                await api.purge(id);
                toast("已永久删除");
                onChanged(false);
              }}
            >
              永久删除
            </button>
          </>
        ) : (
          <>
            <button onClick={async () => setHistory(history ? null : await api.history(id))}>
              {history ? "收起历史" : "修改历史"}
            </button>
            <button
              className="danger"
              onClick={async () => {
                await api.trash(id);
                toast("已移到回收站，30 天内可恢复");
                onChanged(false);
              }}
            >
              删除
            </button>
          </>
        )}
      </div>

      {history && (
        <div className="history">
          {history.length === 0 && <div className="muted">没有历史版本</div>}
          {history.map((h, i) => (
            <div className="history-row" key={i}>
              <span className="muted">{fmtTime(h.updated_at)}</span>
              <span>{h.data.title}</span>
              <span className="mono">{h.data.username}</span>
              <button
                className="small"
                onClick={() => {
                  api.copyText(h.data.password);
                  toast("已复制旧密码，30 秒后自动清除");
                }}
              >
                复制旧密码
              </button>
              <button
                className="small"
                onClick={async () => {
                  await api.update(id, h.data);
                  toast("已恢复到这个版本");
                  setHistory(null);
                  load();
                  onChanged(true);
                }}
              >
                恢复此版本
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
          <input type="radio" checked={mode === "chars"} onChange={() => setMode("chars")} /> 随机字符
        </label>
        <label className="check">
          <input type="radio" checked={mode === "words"} onChange={() => setMode("words")} /> 单词组合
        </label>
      </div>
      {mode === "chars" ? (
        <>
          <label className="slider">
            长度 {opts.length}
            <input type="range" min={8} max={64} value={opts.length} onChange={(e) => setOpts({ ...opts, length: +e.target.value })} />
          </label>
          <div className="row wrap">
            {(
              [
                ["uppercase", "大写"],
                ["lowercase", "小写"],
                ["digits", "数字"],
                ["symbols", "符号"],
                ["avoid_ambiguous", "排除易混字符"],
              ] as const
            ).map(([k, l]) => (
              <label className="check" key={k}>
                <input type="checkbox" checked={opts[k]} onChange={() => toggle(k)} /> {l}
              </label>
            ))}
          </div>
          <label className="gen-text">
            可用符号
            <input
              className="mono"
              value={opts.symbol_set}
              disabled={!opts.symbols}
              placeholder="默认 !@#$%^&*-_=+?.,;:"
              spellCheck={false}
              onChange={(e) => setOpts({ ...opts, symbol_set: e.target.value })}
            />
          </label>
          <label className="gen-text">
            不使用的字符
            <input
              className="mono"
              value={opts.exclude}
              placeholder="例如 {}[]<>"
              spellCheck={false}
              onChange={(e) => setOpts({ ...opts, exclude: e.target.value })}
            />
          </label>
        </>
      ) : (
        <label className="slider">
          单词数 {words}
          <input type="range" min={3} max={8} value={words} onChange={(e) => setWords(+e.target.value)} />
        </label>
      )}
      <div className="row">
        <button type="button" onClick={regen}>
          换一个
        </button>
        <button type="button" className="primary" onClick={() => onUse(value)} disabled={!value}>
          使用这个密码
        </button>
      </div>
    </div>
  );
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
  const [d, setD] = useState<ItemData>(() => ({ ...initial, urls: initial.urls.length ? initial.urls : initial.kind === "login" ? [""] : [] }));
  const [showPw, setShowPw] = useState(isNew);
  const [gen, setGen] = useState(false);
  const [tagText, setTagText] = useState(initial.tags.join(", "));
  const [busy, setBusy] = useState(false);
  const set = <K extends keyof ItemData>(k: K, v: ItemData[K]) => setD((p) => ({ ...p, [k]: v }));
  const setField = (i: number, patch: Partial<Field>) =>
    setD((p) => ({ ...p, fields: p.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) }));

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!d.title.trim() && !d.urls[0]) return toast("请填写标题", true);
    setBusy(true);
    try {
      await onSave({ ...d, tags: tagText.split(/[,，]/).map((t) => t.trim()).filter(Boolean) });
    } catch (err) {
      toast(errText(err), true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="editor" onSubmit={submit}>
      <h2>{isNew ? `新建${kindLabel[d.kind]}` : "编辑"}</h2>
      <label>
        标题
        <input value={d.title} onChange={(e) => set("title", e.target.value)} autoFocus placeholder={d.kind === "login" ? "例如：GitHub" : ""} />
      </label>
      {d.kind === "login" && (
        <>
          <label>
            用户名
            <input value={d.username} onChange={(e) => set("username", e.target.value)} autoComplete="off" />
          </label>
          <label>
            密码
            <div className="input-row">
              <input
                className="mono"
                type={showPw ? "text" : "password"}
                value={d.password}
                onChange={(e) => set("password", e.target.value)}
                autoComplete="new-password"
              />
              <button type="button" className="small" onClick={() => setShowPw(!showPw)}>
                {showPw ? "隐藏" : "显示"}
              </button>
              <button type="button" className="small" onClick={() => setGen(!gen)}>
                生成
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
              {i === 0 ? "网址" : `网址 ${i + 1}`}
              <div className="input-row">
                <input
                  value={u}
                  onChange={(e) => set("urls", d.urls.map((x, j) => (j === i ? e.target.value : x)))}
                  placeholder="https://"
                />
                {d.urls.length > 1 && (
                  <button type="button" className="small" onClick={() => set("urls", d.urls.filter((_, j) => j !== i))}>
                    删除
                  </button>
                )}
              </div>
            </label>
          ))}
          <button type="button" className="link" onClick={() => set("urls", [...d.urls, ""])}>
            ＋ 添加网址
          </button>
          <label>
            两步验证密钥（可选）
            <input
              className="mono"
              value={d.totp}
              onChange={(e) => set("totp", e.target.value)}
              placeholder="base32 密钥或 otpauth:// 链接"
            />
          </label>
        </>
      )}
      {d.fields.map((f, i) => (
        <label key={i}>
          {fieldLabel[f.name] ?? (
            <input className="field-name" value={f.name} placeholder="字段名" onChange={(e) => setField(i, { name: e.target.value })} />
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
              隐藏
            </label>
            <button type="button" className="small" onClick={() => set("fields", d.fields.filter((_, j) => j !== i))}>
              删除
            </button>
          </div>
        </label>
      ))}
      <button type="button" className="link" onClick={() => set("fields", [...d.fields, { name: "", value: "", secret: false }])}>
        ＋ 添加字段
      </button>
      <label>
        备注
        <textarea rows={d.kind === "note" ? 10 : 3} value={d.notes} onChange={(e) => set("notes", e.target.value)} />
      </label>
      <label>
        标签（用逗号分隔）
        <input value={tagText} onChange={(e) => setTagText(e.target.value)} placeholder="工作, 服务器" />
      </label>
      <label className="check">
        <input type="checkbox" checked={d.favorite} onChange={(e) => set("favorite", e.target.checked)} /> 收藏
      </label>
      <div className="row actions">
        <button type="button" onClick={onCancel}>
          取消
        </button>
        <button className="primary" disabled={busy}>
          保存
        </button>
      </div>
    </form>
  );
}

// ---------- audit ----------

const issueLabel: Record<Issue, string> = { weak: "弱密码", reused: "重复使用", insecure_url: "不安全网址（http）" };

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
      <h2>密码检查</h2>
      <p className="muted">只在本机检查，不会上传任何数据。</p>
      <div className="tiles">
        {(["weak", "reused", "insecure_url"] as Issue[]).map((k) => (
          <button key={k} className={`tile ${only === k ? "active" : ""}`} onClick={() => setOnly(only === k ? null : k)}>
            <div className={`tile-num ${r[k] ? "bad" : "good"}`}>{r[k]}</div>
            <div>{issueLabel[k]}</div>
          </button>
        ))}
      </div>
      {entries.length === 0 ? (
        <div className="placeholder">没有发现问题 👍</div>
      ) : (
        <ul className="audit-list">
          {entries.map((e) => (
            <li key={e.id} onClick={() => onOpen(e.id)}>
              <span>{e.title || "（无标题）"}</span>
              <span>
                {e.issues.map((i) => (
                  <span className={`tag ${i}`} key={i}>
                    {issueLabel[i]}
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

/** Minutes → natural Chinese, e.g. 60 → "1 小时", 1440 → "1 天", 0 → "从不自动锁定". */
function autoLockLabel(m: number) {
  if (m === 0) return "从不自动锁定";
  if (m % 1440 === 0) return `${m / 1440} 天`;
  if (m % 60 === 0) return `${m / 60} 小时`;
  return `${m} 分钟`;
}
const AUTO_LOCK_CHOICES = [1, 5, 10, 15, 30, 60, 120, 240, 480, 1440, 0];

const CLI_EXAMPLES = `100pass list                              # 列出条目（不含密码）
100pass get github.com                   # 查看条目，密码默认隐藏
100pass get GitHub --field password      # 只输出密码
100pass read 100pass://GitHub/username   # 按引用读取一个字段
100pass totp GitHub                      # 当前一次性验证码
DB_PASS=100pass://阿里云数据库/password 100pass run -- ./deploy.sh
                                         # 把密码作为环境变量传给命令`;

const CLI_AI_HINT = `需要账号密码时，用 100pass 命令行从 100Pass 密码管理器读取，不要让我手动粘贴：
- 100pass search <关键词> --json 找条目（不含密码）
- 100pass get <条目ID> --field password 读取单个字段（username / password / totp / url / 自定义字段名）
- 传给程序时优先用 100pass run -- <命令>，环境变量写成 100pass://<条目>/<字段>，输出里的密码会被遮住
- 第一次读取时 100Pass 会弹窗让我确认，请稍等。`;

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
      toast(`已安装到 ${where}，打开新的终端窗口即可使用 100pass`);
    } catch (e) {
      toast(errText(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <h3 className="with-icon">
        <span className="cli-badge">&gt;_</span>命令行工具（CLI）
      </h3>
      <p className="muted">
        在终端里用 <code>100pass</code> 命令读取条目、填进脚本，也可以让 Claude Code 等 AI 助手按需读取账号密码。命令行只读，不能修改条目；它从正在运行的
        100Pass 取数据，100Pass 锁定时读不到。第一次读取会弹窗请你确认，允许后 10 分钟内持续使用不再询问，锁定后要重新允许。
      </p>
      <div className="input-row">
        <button onClick={install} disabled={busy}>
          {installed ? "重新安装" : "安装 100pass 命令"}
        </button>
        {installed && <span className="muted small-text">已安装：{installed}</span>}
      </div>
      <pre className="code-block">{CLI_EXAMPLES}</pre>
      <p className="muted small-text">给 AI 助手的说明（可以放进 CLAUDE.md 等项目说明里）：</p>
      <pre className="code-block">{CLI_AI_HINT}</pre>
      <button
        className="small"
        onClick={() =>
          navigator.clipboard.writeText(CLI_AI_HINT).then(
            () => toast("已复制"),
            () => toast("复制失败", true),
          )
        }
      >
        复制这段说明
      </button>
    </section>
  );
}

const IS_MAC = navigator.userAgent.includes("Mac");

/** Sidebar notice when the official site lists a newer version. Hidden for this version once closed. */
function UpdateBanner() {
  const [u, setU] = useState<Latest | null>(null);
  useEffect(() => {
    api.getUpdate().then((s) => s.available && setU(s.latest)).catch(() => undefined);
    const un = listen<Latest>("update-available", (e) => setU(e.payload));
    return () => {
      un.then((f) => f());
    };
  }, []);
  if (!u || localStorage.getItem("update-dismissed") === u.version) return null;
  return (
    <div className="update-banner">
      <button className="x" title="这个版本不再提醒" onClick={() => { localStorage.setItem("update-dismissed", u.version); setU(null); }}>
        ×
      </button>
      <b>新版本 {u.version}</b>
      {u.notes.length > 0 && <ul>{u.notes.slice(0, 3).map((n) => <li key={n}>{n}</li>)}</ul>}
      <button className="primary small" onClick={() => openUrl(u.url)}>去下载</button>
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
    try {
      const r = await api.checkUpdate();
      setSt(r);
      if (r.available && r.latest) localStorage.removeItem("update-dismissed");
      toast(r.available && r.latest ? `有新版本 ${r.latest.version}` : "已是最新版本");
    } catch (e) {
      toast(errText(e), true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section>
      <h3>更新</h3>
      <label className="check">
        <input type="checkbox" checked={prefs.check_updates} onChange={(e) => toggle(e.target.checked)} />
        有新版本时提醒我
      </label>
      <div className="row">
        <button className="small" disabled={busy} onClick={checkNow}>{busy ? "正在检查…" : "现在检查"}</button>
        {st?.available && st.latest && (
          <button className="small primary" onClick={() => openUrl(st.latest!.url)}>下载 {st.latest.version}</button>
        )}
      </div>
      <p className="muted small-text">
        每天两次读取官网上的版本号文件（prompt2app.dev），不发送任何账号或保险库信息。发现新版本时在侧边栏提醒，安装由你自己下载完成。
      </p>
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
      <h3>启动</h3>
      <label className="check">
        <input type="checkbox" checked={on} onChange={(e) => toggle(e.target.checked)} />
        登录时启动
      </label>
      <p className="muted small-text">开机登录后自动在{IS_MAC ? "菜单栏" : "任务栏通知区域"}运行，不弹出窗口，浏览器插件随时可用。保险库仍是锁定状态，要输入主密码才能用。</p>
      {icons && (
        <>
          {IS_MAC && (
            <label className="check">
              <input type="checkbox" checked={icons.dock} disabled={icons.dock && !icons.tray} onChange={(e) => setIcon({ show_dock_icon: e.target.checked })} />
              在程序坞中显示图标
            </label>
          )}
          <label className="check">
            <input
              type="checkbox"
              checked={icons.tray}
              disabled={IS_MAC && icons.tray && !icons.dock}
              onChange={(e) => setIcon({ show_tray_icon: e.target.checked })}
            />
            在{IS_MAC ? "菜单栏" : "任务栏通知区域"}显示图标
          </label>
          <p className="muted small-text">
            {IS_MAC
              ? "两个图标至少保留一个。只留菜单栏图标时，100Pass 在后台运行；只留程序坞图标时，点程序坞图标打开窗口。"
              : "隐藏后关掉窗口，100Pass 仍在后台运行；从开始菜单再次打开 100Pass 就能回到窗口。"}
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
      <h3>网站图标</h3>
      <label className="check">
        <input type="checkbox" checked={prefs.show_site_icons} onChange={(e) => toggle(e.target.checked)} />
        登录条目显示网站图标
      </label>
      <p className="muted small-text">
        100Pass 直接向条目里的网址请求图标，不经过任何第三方服务；图标加密保存在保险库里。IP 地址和内网地址不会去取。
      </p>
    </section>
  );
}

function AutoLockSection({ toast }: { toast: Toast }) {
  const [prefs, setPrefs] = useState<Settings | null>(null);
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
      <h3>自动锁定</h3>
      <div className="input-row">
        {prefs.auto_lock_minutes !== 0 && "闲置"}
        <select value={prefs.auto_lock_minutes} onChange={(e) => update({ auto_lock_minutes: +e.target.value })}>
          {AUTO_LOCK_CHOICES.map((m) => (
            <option key={m} value={m}>
              {autoLockLabel(m)}
            </option>
          ))}
        </select>
        {prefs.auto_lock_minutes !== 0 && "后锁定"}
      </div>
      {prefs.auto_lock_minutes === 0 && (
        <p className="warn">电脑离开时别人可以直接看到你的密码，只建议在家里自己用的电脑上选。</p>
      )}
      <label className="check">
        <input type="checkbox" checked={prefs.lock_on_sleep} onChange={(e) => update({ lock_on_sleep: e.target.checked })} />
        电脑睡眠或锁屏时锁定
      </label>
      <label className="check">
        <input type="checkbox" checked={prefs.lock_on_close} onChange={(e) => update({ lock_on_close: e.target.checked })} />
        关闭窗口时锁定
      </label>
      <p className="muted small-text">
        关闭窗口只会隐藏，100Pass 仍在菜单栏（托盘）里运行，保持解锁，直到自动锁定时间到。要彻底退出请用菜单栏图标里的「退出」或 ⌘Q（退出时会锁定）。
      </p>
      <p className="muted small-text">
        锁定期间在浏览器里登录，照样可以点「保存」：账号先暂存在内存里，下次解锁时自动存进 100Pass（期间退出 100Pass 则不保存）。
      </p>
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
      <h2>设置</h2>

      <section>
        <h3>浏览器插件</h3>
        <p className="muted">
          装好 100Pass 浏览器插件后，点下面的按钮让 Chrome / Edge 能连上桌面 App。连接只在本机，不走网络；插件只能拿到当前网站对应的密码。
        </p>
        <button
          onClick={() =>
            run(async () => {
              const list = await api.installBrowserIntegration();
              toast(`已连接：${list.join("、")}。请重启浏览器`);
            })
          }
        >
          连接浏览器
        </button>
      </section>

      <CliSection toast={toast} />

      <ImportPanel toast={toast} onImported={onImported} />

      <section>
        <h3>备份</h3>
        <p className="muted">把全部条目导出成一个加密文件，用单独设置的备份密码保护。</p>
        <div className="input-row">
          <input type="password" placeholder="备份密码（至少 8 位）" value={backupPw} onChange={(e) => setBackupPw(e.target.value)} />
          <button
            disabled={backupPw.length < 8}
            onClick={() =>
              run(async () => {
                const date = new Date().toISOString().slice(0, 10);
                const path = await save({ defaultPath: `100Pass-备份-${date}.json` });
                if (!path) return;
                const n = await api.exportBackup(path, backupPw);
                toast(`已备份 ${n} 个条目`);
              })
            }
          >
            导出加密备份
          </button>
          <button
            disabled={backupPw.length < 8}
            onClick={() =>
              run(async () => {
                const path = await open({ multiple: false, filters: [{ name: "100Pass 备份", extensions: ["json"] }] });
                if (typeof path !== "string") return;
                const r = await api.restoreBackup(path, backupPw);
                toast(`已恢复 ${r.imported} 个条目`);
                onImported();
              })
            }
          >
            从备份恢复
          </button>
        </div>
      </section>

      <StartupSection toast={toast} />
      <AutoLockSection toast={toast} />
      <SiteIconSection toast={toast} />

      <section>
        <h3>账户密钥与应急包</h3>
        <p className="muted">换电脑时需要账户密钥。输入主密码后可以再次查看。</p>
        {revealed ? (
          <>
            <div className="account-key">{revealed}</div>
            <div className="row">
              <button
                onClick={() =>
                  run(async () => {
                    const path = await save({ defaultPath: "100Pass-应急包.txt" });
                    if (!path) return;
                    await api.saveTextFile(path, emergencyKitText(revealed, status.email));
                    toast("已保存，打印后请删除电子版");
                  })
                }
              >
                保存应急包
              </button>
              <button onClick={() => setRevealed("")}>隐藏</button>
            </div>
          </>
        ) : (
          <div className="input-row">
            <input type="password" placeholder="主密码" value={revealPw} onChange={(e) => setRevealPw(e.target.value)} />
            <button
              disabled={!revealPw}
              onClick={() =>
                run(async () => {
                  setRevealed(await api.revealAccountKey(revealPw));
                  setRevealPw("");
                })
              }
            >
              查看
            </button>
          </div>
        )}
      </section>

      <section>
        <h3>修改主密码</h3>
        <div className="stack">
          <input type="password" placeholder="当前主密码" value={oldPw} onChange={(e) => setOldPw(e.target.value)} />
          <input type="password" placeholder="新主密码（至少 8 位）" value={newPw} onChange={(e) => setNewPw(e.target.value)} />
          <StrengthBar password={newPw} />
          <input type="password" placeholder="再输一次新主密码" value={newPw2} onChange={(e) => setNewPw2(e.target.value)} />
          <button
            disabled={!oldPw || newPw.length < 8 || newPw !== newPw2}
            onClick={() =>
              run(async () => {
                await api.changeMasterPassword(oldPw, newPw);
                setOldPw("");
                setNewPw("");
                setNewPw2("");
                toast("主密码已修改");
              })
            }
          >
            修改
          </button>
          {newPw2 && newPw !== newPw2 && <div className="error-text">两次输入的新主密码不一样</div>}
        </div>
      </section>

      <UpdateSection toast={toast} />

      <section>
        <h3>关于</h3>
        <p className="muted">
          100Pass {appVersion} · 作者{" "}
          <a href="https://prompt2app.dev" onClick={(e) => { e.preventDefault(); openUrl("https://prompt2app.dev"); }}>
            prompt2app
          </a>
          {status.email && ` · ${status.email}`}
          <br />
          数据用主密码和账户密钥加密，只存在本机。快捷键：⌘/Ctrl+F 搜索，⌘/Ctrl+N 新建，⌘/Ctrl+L 锁定。
        </p>
      </section>
    </div>
  );
}
