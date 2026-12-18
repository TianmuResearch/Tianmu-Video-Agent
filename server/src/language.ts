import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { join, parse } from "node:path";

export const requestLanguage = new AsyncLocalStorage<"en" | "zh">();
export const inEnglish = () => requestLanguage.getStore() === "en";
export function localizedFile(dir: string, filename: string): string {
  if (inEnglish()) {
    const { name, ext } = parse(filename);
    const candidate = join(dir, name + ".en" + ext);
    if (existsSync(candidate)) return candidate;
  }
  return join(dir, filename);
}

export const localize = (en: string, zh: string): string => inEnglish() ? en : zh;
