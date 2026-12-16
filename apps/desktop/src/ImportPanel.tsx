import { Fragment, ReactNode, useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api, ConflictMode, ImportPreview, ImportSource, ImportSummary, kindLabel } from "./api";
import { t } from "./i18n";

type Toast = (text: string, error?: boolean) => void;

const errText = (e: unknown) => (typeof e === "string" ? e : e instanceof Error ? e.message : String(e));

/** Translated sentence with React nodes in place of its `{name}` placeholders (for <b> numbers). */
function rich(key: string, vars: Record<string, ReactNode>): ReactNode[] {
  return t(key)
    .split(/\{(\w+)\}/)
    .map((part, i) => <Fragment key={i}>{i % 2 ? (vars[part] ?? `{${part}}`) : part}</Fragment>);
}

/** Brief, generic export instructions: menu names differ between versions, so no exact paths. */
const SOURCE_IDS: (ImportSource | "auto")[] = [
  "auto", "onepassword", "chrome", "edge", "apple", "firefox", "bitwarden", "lastpass",
  "dashlane", "keepass", "protonpass", "nordpass", "enpass", "keeper", "roboform", "other",
];
const sources = () =>
  SOURCE_IDS.map((id) => ({ id, label: t(`import.src.${id}.label`), howto: t(`import.src.${id}.howto`) }));

const DEFAULT_CONFLICT: ConflictMode = "keep_both";

export function ImportPanel({ toast, onImported }: { toast: Toast; onImported: () => void }) {
  const SOURCES = sources();
  const [source, setSource] = useState<ImportSource | "auto">("auto");
  const [path, setPath] = useState<string | null>(null);
  const [conflict, setConflict] = useState<ConflictMode>(DEFAULT_CONFLICT);
  const [tag, setTag] = useState("");
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [showAllWarnings, setShowAllWarnings] = useState(false);

  const howto = SOURCES.find((s) => s.id === source)?.howto ?? "";
  const request = (p: string, c: ConflictMode, t_: string) => ({
    path: p,
    source: source === "auto" ? null : source,
    options: { conflict: c, tag: t_.trim() || null },
  });

  const loadPreview = async (p: string, c: ConflictMode, t_: string) => {
    setBusy(true);
    try {
      setPreview(await api.importPreview(request(p, c, t_)));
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
      // Documents people keep accounts in too. An old .doc can be picked so that it gets told to be saved as .docx.
      filters: [
        {
          name: t("import.fileFilter"),
          extensions: ["csv", "json", "1pux", "xml", "txt", "xlsx", "xlsm", "xls", "xlsb", "ods", "docx", "doc", "pdf"],
        },
      ],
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
      setTag(t("import.tagDefault", { source: p.source_label || t("import.genericManager") }));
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
      toast(t("import.toast.done", { n: r.imported }));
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
      <h3>{t("import.title")}</h3>
      <p className="muted">{t("import.intro")}</p>

      {summary ? (
        <div className="import-result">
          <p>
            {rich("import.done", {
              imported: <b>{summary.imported}</b>,
              updated: <b>{summary.updated}</b>,
              skipped: <b>{summary.skipped_duplicates}</b>,
              failed: <b>{summary.failed_rows}</b>,
            })}
          </p>
          <p className="warn">{t("import.deleteWarn")}</p>
          <WarningList warnings={summary.warnings} total={summary.warnings_total} show={showAllWarnings} setShow={setShowAllWarnings} />
          <div className="row">
            <button onClick={reset}>{t("import.again")}</button>
          </div>
        </div>
      ) : (
        <>
          <div className="input-row">
            {t("import.source")}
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
              {path ? t("import.reselect") : t("import.pickFile")}
            </button>
            {busy && <span className="muted">{t("import.busy")}</span>}
          </div>

          {preview && path && (
            <div className="import-preview">
              <p>
                {rich("import.detected", {
                  source: <b>{preview.source_label || t("import.unknownFormat")}</b>,
                  total: preview.total,
                  login: preview.by_kind.login,
                  note: preview.by_kind.note,
                  card: preview.by_kind.card,
                  identity: preview.by_kind.identity,
                })}
              </p>
              <p>
                {rich("import.willAdd", { n: <b>{preview.to_create}</b> })}
                {preview.to_update > 0 && <>{rich("import.willUpdate", { n: <b>{preview.to_update}</b> })}</>}
                {rich("import.skipSame", { n: <b>{preview.skipped_duplicates}</b> })}
                {preview.failed_rows > 0 && <>{rich("import.failedRows", { n: <b>{preview.failed_rows}</b> })}</>}
                {t("import.end")}
              </p>

              {preview.sample.length > 0 && (
                <div className="import-sample">
                  <table>
                    <thead>
                      <tr>
                        <th>{t("import.col.type")}</th>
                        <th>{t("import.col.title")}</th>
                        <th>{t("import.col.username")}</th>
                        <th>{t("import.col.url")}</th>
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
                  {preview.total > preview.sample.length && <p className="muted small-text">{t("import.showingFirst", { n: preview.sample.length })}</p>}
                </div>
              )}

              <WarningList warnings={preview.warnings} total={preview.warnings_total} show={showAllWarnings} setShow={setShowAllWarnings} />

              <fieldset className="import-options">
                <legend>{t("import.conflict.legend")}</legend>
                <label className="check">
                  <input type="radio" name="conflict" checked={conflict === "keep_both"} onChange={() => setConflict("keep_both")} disabled={busy} />
                  {t("import.conflict.keepBoth")}
                </label>
                <label className="check">
                  <input type="radio" name="conflict" checked={conflict === "update_password"} onChange={() => setConflict("update_password")} disabled={busy} />
                  {t("import.conflict.update")}
                </label>
                <p className="muted small-text">{t("import.sameNote")}</p>
              </fieldset>

              <div className="input-row">
                {t("import.tag")}
                <input value={tag} onChange={(e) => setTag(e.target.value)} placeholder={t("import.tagPlaceholder")} disabled={busy} />
              </div>

              <div className="row">
                <button className="primary" onClick={() => void commit()} disabled={busy || importable === 0}>
                  {importable > 0 ? t("import.commitN", { n: importable }) : t("import.nothing")}
                </button>
                <button onClick={reset} disabled={busy}>
                  {t("import.cancel")}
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
      <p className="small-text">{t("import.warnCount", { n: total })}</p>
      <ul>
        {list.map((w, i) => (
          <li key={i} className="small-text">
            {w}
          </li>
        ))}
      </ul>
      {warnings.length > 5 && (
        <button className="link" onClick={() => setShow(!show)}>
          {show ? t("import.collapse") : t("import.showAll", { n: warnings.length })}
        </button>
      )}
    </div>
  );
}
