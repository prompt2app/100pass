// The feedback page: opened from the popup's footer. It is a tab, not the popup, because the popup
// closes as soon as the screenshot file picker opens. The SDK dialog is the whole UI; closing it closes this tab.
import P2AFeedback from "../../utils/feedback/p2a-feedback.js";
import { getLang, loadLang, t } from "../../utils/i18n";

async function start() {
  await loadLang();
  document.title = t("feedback.title");
  document.documentElement.lang = { zh: "zh-CN", en: "en", ja: "ja" }[getLang()];
  P2AFeedback.open({
    app: "100pass",
    version: chrome.runtime.getManifest().version,
    platform: P2AFeedback.detectPlatform(), // "chrome" or "edge"
    lang: getLang(),
    theme: "auto",
    onClose: () => window.close(),
  });
}

void start();
