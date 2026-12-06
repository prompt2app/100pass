// Interface size (小 / 标准 / 大): the whole window is zoomed. Kept on this computer only (localStorage),
// set in 设置 or with ⌘+ / ⌘- / ⌘0 (Ctrl on Windows).
import { useSyncExternalStore } from "react";

export type UiScale = "small" | "standard" | "large";
export const UI_SCALES: UiScale[] = ["small", "standard", "large"];
// 小 is the original size and the default; 标准 / 大 enlarge from it.
const FACTOR: Record<UiScale, number> = { small: 1, standard: 1.05, large: 1.12 };
const DEFAULT: UiScale = "small";
const KEY = "p100.uiScale";

let current: UiScale = (() => {
  const v = localStorage.getItem(KEY) as UiScale | null;
  return v && UI_SCALES.includes(v) ? v : DEFAULT;
})();
const listeners = new Set<() => void>();

function apply() {
  // CSS zoom keeps the layout correct (menus, scroll areas), unlike a transform.
  (document.documentElement.style as CSSStyleDeclaration & { zoom: string }).zoom = String(FACTOR[current]);
  document.documentElement.style.setProperty("--ui-zoom", String(FACTOR[current]));
}

export function setUiScale(s: UiScale) {
  if (s === current) return;
  current = s;
  localStorage.setItem(KEY, s);
  apply();
  listeners.forEach((f) => f());
}

export function useUiScale(): UiScale {
  return useSyncExternalStore(
    (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    () => current,
  );
}

/** Apply the saved size and listen for ⌘+ / ⌘- / ⌘0. Called once at startup. */
export function initUiScale() {
  apply();
  const winH = () => document.documentElement.style.setProperty("--win-h", `${window.innerHeight}px`);
  winH();
  window.addEventListener("resize", winH);
  window.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
    const i = UI_SCALES.indexOf(current);
    if (e.key === "=" || e.key === "+") setUiScale(UI_SCALES[Math.min(i + 1, UI_SCALES.length - 1)]);
    else if (e.key === "-" || e.key === "_") setUiScale(UI_SCALES[Math.max(i - 1, 0)]);
    else if (e.key === "0") setUiScale(DEFAULT);
    else return;
    e.preventDefault();
  });
}
