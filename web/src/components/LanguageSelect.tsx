import { setLanguage, useLanguage } from "../locale";

export function LanguageSelect() {
  const current = useLanguage();
  return (
    <select className="ws-btn language-select" value={current}
      aria-label={current === "en" ? "Interface language" : "界面语言"}
      onChange={e => setLanguage(e.target.value === "zh" ? "zh" : "en")}>
      <option value="en" lang="en">English</option>
      <option value="zh" lang="zh-CN">中文</option>
    </select>
  );
}
