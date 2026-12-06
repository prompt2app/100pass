import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import { api } from "./api";
import { Lang, setLang, useLang } from "./i18n";
import "./styles.css";
import { initUiScale } from "./uiScale";

initUiScale();

/** Remount the app when the language changes so every label is redrawn. */
function Root() {
  const lang = useLang();
  return <App key={lang} />;
}

const browserLang = (): Lang => {
  const l = navigator.language.toLowerCase();
  return l.startsWith("zh") ? "zh" : l.startsWith("ja") ? "ja" : "en";
};

api
  .uiLanguage()
  .then((l) => setLang(l as Lang))
  .catch(() => setLang(browserLang()))
  .finally(() => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <Root />
      </React.StrictMode>,
    );
  });
