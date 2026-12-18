import { useSyncExternalStore } from "react";
import messages from "./locales/en.json";

export type Language = "en" | "zh";
const key = "tianmu.language";
const english: Record<string, string> = messages;
let current: Language = "en";
try { if (localStorage.getItem(key) === "zh") current = "zh"; } catch { /* Storage is optional. */ }
const listeners = new Set<() => void>();
export const language = () => current;

function apply(value: Language) {
  current = value;
  if (typeof document !== "undefined") {
    document.documentElement.lang = value === "zh" ? "zh-CN" : "en";
    document.title = value === "zh" ? "天目 · 视频生成" : "TianMu Video Agent";
  }
  listeners.forEach(update => update());
}
export function setLanguage(value: Language) {
  try { localStorage.setItem(key, value); } catch { /* Remember for this tab only. */ }
  apply(value);
}
if (typeof window !== "undefined") {
  apply(current);
  window.addEventListener("storage", e => { if (e.key === key) apply(e.newValue === "zh" ? "zh" : "en"); });
}
function subscribe(update: () => void) {
  listeners.add(update);
  return () => { listeners.delete(update); };
}
export const useLanguage = () => useSyncExternalStore(subscribe, language, () => "en" as const);
export const t = (text: string): string => current === "en" ? english[text] ?? text : text;
