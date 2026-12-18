import { LanguageSelect } from "./components/LanguageSelect";
import { t as uiText, useLanguage } from "./locale";
/**
 * 手机预览外壳：一条工具条 + 一个 iPhone 尺寸的 iframe，iframe 里跑的是真正的 App。
 *
 * 用 iframe 是必须的，不是偷懒：响应式全靠 `@media (max-width: …)`，
 * 缩容器不会触发，只有独立视口才会（见 viewMode.ts 的说明）。
 */
import { useState } from "react";
import { setMode } from "./viewMode";
import { DEVICES } from "./devices";

export function DevicePreview() {
  useLanguage();
  const [dev, setDev] = useState(DEVICES[0]);
  return (
    <div className="dp-root">
      <div className="dp-bar">
        <LanguageSelect />
        <span className="dp-title">{uiText("手机预览")}</span>
        <select
          className="dp-select"
          value={dev.name}
          onChange={(e) => setDev(DEVICES.find((d) => d.name === e.target.value) ?? DEVICES[0])}
        >
          {DEVICES.map((d) => (
            <option key={d.name} value={d.name}>
              {uiText(d.name)} · {d.w}×{d.h}
            </option>
          ))}
        </select>
        <span className="dp-hint">{uiText("iframe 独立视口，媒体查询与真机一致")}</span>
        <button
          className="dp-btn"
          onClick={() => {
            setMode("pc");
            location.reload();
          }}
        >{uiText("🖥 切回电脑版")}</button>
      </div>
      <div className="dp-stage">
        {/* 将尺寸设在 iframe 上，以便媒体查询使用所选视口。 */}
        <div className="dp-phone">
          {/* src 用当前地址：iframe 里 isFramed() 为真 → 直接渲染 App，不会再套一层 */}
          <iframe
            className="dp-frame"
            style={{ width: dev.w, height: dev.h }}
            src={location.href}
            title={uiText("手机预览")}
          />
        </div>
      </div>
    </div>
  );
}
