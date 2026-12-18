/**
 * 前端样式自测用的「设备预览」模式。
 *
 * 为什么要套 iframe 而不是把容器缩窄：响应式规则全是 `@media (max-width: …)`，
 * 吃的是**视口宽度**。把 div 缩到 390px，媒体查询一条都不会触发，
 * 看到的只是被挤窄的桌面版。同源 iframe 有自己的视口，手机样式才是真的生效。
 */
export type ViewMode = "pc" | "phone";

const KEY = "tianmu.viewmode";

/** 当前是否跑在预览 iframe 内。套了才不会无限套娃，也据此隐藏预览工具条 */
export const isFramed = (): boolean => {
  try {
    return window.self !== window.top;
  } catch {
    return true; // 跨源读 top 抛错，说明确实被嵌了
  }
};

/** 用户显式选过的模式；没选过返回 undefined */
export function explicitMode(): ViewMode | undefined {
  const v = localStorage.getItem(KEY);
  return v === "pc" || v === "phone" ? v : undefined;
}

export function setMode(m: ViewMode): void {
  localStorage.setItem(KEY, m);
}

/** 默认使用桌面布局，显式选择手机预览后记住该选择。 */
export function resolveMode(): ViewMode {
  return explicitMode() ?? "pc";
}
