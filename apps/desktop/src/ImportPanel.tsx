import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, ConflictMode, ImportPreview, ImportSource, ImportSummary, kindLabel } from "./api";

type Toast = (text: string, error?: boolean) => void;

const errText = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : String(e));

/** Brief, generic export instructions: menu names differ between versions, so no exact paths. */
const SOURCES: { id: ImportSource | "auto"; label: string; howto: string }[] = [
  { id: "auto", label: "自动识别（推荐）", howto: "不确定来源就选这个，会根据文件内容判断格式。" },
  { id: "onepassword", label: "1Password", howto: "导出全部保管库，格式选 1PUX（或 CSV），不要设置导出密码。" },
  { id: "chrome", label: "Google 密码管理器 / Chrome / Brave", howto: "在浏览器或 Google 密码管理器的设置里找到「导出密码」，得到 CSV 文件。" },
  { id: "edge", label: "Microsoft Edge", howto: "在 Edge 的密码设置里找到「导出密码」，得到 CSV 文件。" },
  { id: "apple", label: "Apple 密码 / Safari", howto: "在 macOS 的「密码」或 Safari 的密码设置里导出为 CSV。" },
  { id: "firefox", label: "Firefox", howto: "在 Firefox 的登录名和密码设置里导出登录名（CSV）。" },
  { id: "bitwarden", label: "Bitwarden", howto: "在导出功能里选 JSON 或 CSV，不要加密。" },
  { id: "lastpass", label: "LastPass", howto: "在 LastPass 的导出功能里选 CSV。" },
  { id: "dashlane", label: "Dashlane", howto: "在 Dashlane 的导出功能里选 CSV，不要加密。" },
  { id: "keepass", label: "KeePass / KeePassXC", howto: "导出为 CSV 或 XML，不要加密（.kdbx 数据库文件本身无法导入）。" },
  { id: "protonpass", label: "Proton Pass", howto: "在设置里导出，选未加密的 JSON 或 CSV。" },
  { id: "nordpass", label: "NordPass", howto: "在导出功能里选 CSV。" },
  { id: "enpass", label: "Enpass", howto: "在备份或导出功能里选 JSON，不要加密。" },
  { id: "keeper", label: "Keeper", howto: "导出为 CSV。Keeper 的 CSV 没有表头，会按列顺序读取，请在预览里核对。" },
  { id: "roboform", label: "RoboForm", howto: "在导出功能里选 CSV。" },
  { id: "other", label: "其他 CSV / JSON", howto: "带标题、用户名、密码或网址列的 CSV，或 JSON 导出，都可以尝试。" },
];

const DEFAULT_CONFLICT: ConflictMode = "keep_both";

export function ImportPanel({ toast, onImported }: { toast: Toast; onImported: () => void }) {
  const [source, setSource] = useState<ImportSource | "auto">("auto");
  const [path, setPath] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictMode>(DEFAULT_CONFLICT);
  const [tag, setTag] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [showAllWarnings, setShowAllWarnings] = useState(false);

  const howto = SOURCES.find((s) => s.id === source)?.howto ?? "";
  const request = (p: string, c: ConflictMode, t: string) => ({
    path: p,
    source: source === "auto" ? null : source,
    options: { conflict: c, tag: t.trim() || null },
  });

  const loadPreview = async (p: string, c: ConflictMode, t: string) => {
    setBusy(true);
    try {
      setPreview(await api.importPreview(request(p, c, t)));
    } catch (e) {
      setPreview(null);
      toast(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const pickFile = async () => {
    const picked = await open({
      multiple: false,
      filters: [{ name: "导出文件", extensions: ["csv", "json", "1pux", "xml", "txt"] }],
    });
    if (typeof picked !== "string") return;
    setSummary(null);
    setPath(picked);
    setConflict(DEFAULT_CONFLICT);
    setShowAllWarnings(false);
    // The tag is filled from the detected source once the preview comes back.
    setTag("");
    setBusy(true);
    try {
      const p = await api.importPreview({ path: picked, source: source === "auto" ? null : source, options: { conflict: DEFAULT_CONFLICT, tag: null } });
      setPreview(p);
      setTag(`导入自 ${p.source_label || "密码管理器"}`);
    } catch (e) {
      setPreview(null);
      setPath(null);
      toast(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  // Changing the duplicate policy changes the counts, so refresh the preview.
  useEffect(() => {
    if (path && preview) void loadPreview(path, conflict, tag);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conflict]);

  const commit = async () => {
    if (!path || !preview) return;
    setBusy(true);
    try {
      const r = await api.importCommit(request(path, conflict, tag));
      setSummary(r);
      setPreview(null);
      setPath(null);
      toast(`导入完成：新增 ${r.imported} 个`);
      onImported();
    } catch (e) {
      toast(errText(e), true);
    } finally {
      setBusy(false);
    }
  };

  const reset = () => {
    setSummary(null);
    setPreview(null);
    setPath(null);
  };

  const importable = preview ? preview.to_create + preview.to_update : 0;

  return (
    <section>
      <h3>导入</h3>
      <p className="muted">
        从其它密码管理器导入。文件是明文的，导入完成后请删除它。导入全程在本机完成，不联网。
      </p>

      {summary ? (
        <div className="import-result">
          <p>
            新增 <b>{summary.imported}</b> 个，更新密码 <b>{summary.updated}</b> 个，跳过重复 <b>{summary.skipped_duplicates}</b> 个，无法读取 <b>{summary.failed_rows}</b> 行。
          </p>
          <p className="warn">请现在删除导出的文件。它包含所有密码的明文。</p>
          <WarningList warnings={summary.warnings} total={summary.warnings_total} show={showAllWarnings} setShow={setShowAllWarnings} />
          <div className="row">
            <button onClick={reset}>再导入一个文件</button>
          </div>
        </div>
      ) : (
        <>
          <div className="input-row">
            来源
            <select value={source} onChange={(e) => setSource(e.target.value as ImportSource | "auto")} disabled={busy}>
              {SOURCES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          </div>
          <p className="muted small-text">{howto}</p>
          <div className="row">
            <button onClick={() => void pickFile()} disabled={busy}>
              {path ? "重新选择文件" : "选择文件…"}
            </button>
            {busy && <span className="muted">处理中…</span>}
          </div>

          {preview && path && (
            <div className="import-preview">
              <p>
                识别为 <b>{preview.source_label || "未知格式"}</b>，共 {preview.total} 个条目：登录 {preview.by_kind.login}，备注 {preview.by_kind.note}，银行卡 {preview.by_kind.card}，身份 {preview.by_kind.identity}。
              </p>
              <p>
                将新增 <b>{preview.to_create}</b> 个
                {preview.to_update > 0 && (
                  <>
                    ，更新密码 <b>{preview.to_update}</b> 个
                  </>
                )}
                ，跳过完全相同的重复 <b>{preview.skipped_duplicates}</b> 个
                {preview.failed_rows > 0 && (
                  <>
                    ，无法读取 <b>{preview.failed_rows}</b> 行
                  </>
                )}
                。
              </p>

              {preview.sample.length > 0 && (
                <div className="import-sample">
                  <table>
                    <thead>
                      <tr>
                        <th>类型</th>
                        <th>标题</th>
                        <th>用户名</th>
                        <th>网址</th>
                      </tr>
                    </thead>
                    <tbody>
                      {preview.sample.map((r, i) => (
                        <tr key={i}>
                          <td>{kindLabel[r.kind]}</td>
                          <td>{r.title}</td>
                          <td>{r.username}</td>
                          <td className="mono">{r.url}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {preview.total > preview.sample.length && <p className="muted small-text">只显示前 {preview.sample.length} 个。密码不会显示。</p>}
                </div>
              )}

              <WarningList warnings={preview.warnings} total={preview.warnings_total} show={showAllWarnings} setShow={setShowAllWarnings} />

              <fieldset className="import-options">
                <legend>遇到已有条目时</legend>
                <label className="check">
                  <input type="radio" name="conflict" checked={conflict === "keep_both"} onChange={() => setConflict("keep_both")} disabled={busy} />
                  作为新条目导入（默认，不丢失任何密码）
                </label>
                <label className="check">
                  <input type="radio" name="conflict" checked={conflict === "update_password"} onChange={() => setConflict("update_password")} disabled={busy} />
                  用导入的密码更新已有条目（旧密码保存在历史版本里）
                </label>
                <p className="muted small-text">完全相同（网站、用户名、密码都一样）的条目总是跳过。</p>
              </fieldset>

              <div className="input-row">
                标签
                <input value={tag} onChange={(e) => setTag(e.target.value)} placeholder="留空则不加标签" disabled={busy} />
              </div>

              <div className="row">
                <button className="primary" onClick={() => void commit()} disabled={busy || importable === 0}>
                  {importable > 0 ? `开始导入（${importable} 个）` : "没有需要导入的条目"}
                </button>
                <button onClick={reset} disabled={busy}>
                  取消
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function WarningList({ warnings, total, show, setShow }: { warnings: string[]; total: number; show: boolean; setShow: (v: boolean) => void }) {
  if (total === 0) return null;
  const list = show ? warnings : warnings.slice(0, 5);
  return (
    <div className="import-warnings">
      <p className="small-text">注意（{total} 条）：</p>
      <ul>
        {list.map((w, i) => (
          <li key={i} className="small-text">
            {w}
          </li>
        ))}
      </ul>
      {warnings.length > 5 && (
        <button className="link" onClick={() => setShow(!show)}>
          {show ? "收起" : `显示全部 ${warnings.length} 条`}
        </button>
      )}
    </div>
  );
}
