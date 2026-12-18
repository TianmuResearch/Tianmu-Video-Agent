import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const API_TARGET = process.env.VITE_API_TARGET ?? "http://localhost:8787";

// 子路径部署：本地/SSH 直连用默认 "/"；走 code-server 代理时设
//   VITE_BASE=/absproxy/5173/  （/absproxy 不剥前缀，需与 Vite base 一致）
const BASE = process.env.VITE_BASE ?? "/";
const PREFIX = BASE.replace(/\/$/, ""); // "" 或 "/absproxy/5173"

// 代理键随 base 变化：base="/" 时即 "/api"、"/media"（无操作 rewrite）
const proxyForBackend = {
  target: API_TARGET,
  changeOrigin: true,
  // 把 base 前缀去掉后再转发给后端（后端只认 /api、/media）
  rewrite: (p: string) => (PREFIX && p.startsWith(PREFIX) ? p.slice(PREFIX.length) : p),
};

export default defineConfig({
  base: BASE,
  plugins: [react()],
  server: {
    // 绑定 0.0.0.0，让 code-server / 反向代理能从 0.0.0.0:5173 连入（默认只听 localhost）
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // 走 https 子路径代理时，HMR websocket 需从 443 端口按域名回连
    hmr: PREFIX ? { clientPort: 443, protocol: "wss" } : undefined,
    proxy: {
      // SSE + REST 都转发到后端；关闭缓冲保证流式
      [`${PREFIX}/api`]: proxyForBackend,
      [`${PREFIX}/media`]: proxyForBackend,
      // 分享页的公开接口（不走 tenantMiddleware，故独立前缀，见 server/src/share.ts）
      [`${PREFIX}/share-api`]: proxyForBackend,
    },
  },
});
