import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import { SharePage } from "./SharePage";
import { DevicePreview } from "./DevicePreview";
import { isFramed, resolveMode } from "./viewMode";
import "./styles.css";

// 分享页必须在这里分叉、不能在 App 内 early return：
// App 的 hooks 在早退之前就已经跑了 fetchMe/fetchAgents（要鉴权），
// 还会 newConv() 给每个陌生访客本地建一条垃圾会话。
const share = window.location.hash.match(/^#\/s\/([a-f0-9]{32})/);

// 手机预览：只有**顶层**才套外壳；iframe 内 isFramed() 为真，直接渲染 App（防无限套娃）
const phonePreview = !share && !isFramed() && resolveMode() === "phone";

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    {share ? (
      <SharePage token={share[1]} />
    ) : phonePreview ? (
      <DevicePreview />
    ) : (
      <App />
    )}
  </React.StrictMode>,
);
