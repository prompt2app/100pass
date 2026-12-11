// 「反馈问题」弹窗（SDK 见 lib/p2a-feedback.js）。只有用户在弹窗里点提交时，才会把填写的内容发到 prompt2app.cn。
import { getVersion } from "@tauri-apps/api/app";
import P2AFeedback from "./lib/p2a-feedback.js";
import { getLang } from "./i18n";

/** Open the feedback dialog for this app; the language is the interface language, the theme follows the system. */
export async function openFeedback(): Promise<void> {
  P2AFeedback.open({ app: "100pass", version: await getVersion(), lang: getLang(), theme: "auto" });
}
