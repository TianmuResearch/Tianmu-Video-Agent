/** 在 SDK 初始化后恢复用户配置的环境代理。 */
import { createRequire } from "node:module";

let applied = false;

export function ensureEnvProxyDispatcher(): void {
  if (applied) return;
  applied = true;
  if (!process.env.NODE_USE_ENV_PROXY) return; // 未启用 env 代理（本地直连），不干预

  try {
    // 解析到 pi 所在位置，再从那里 require("undici") —— 拿到 pi 用的同一个 undici 实例
    const requireFromPi = createRequire(
      import.meta.resolve("@earendil-works/pi-coding-agent"),
    );
    // undici 非顶层依赖，用内联类型避免依赖其类型声明
    const undici = requireFromPi("undici") as {
      setGlobalDispatcher: (d: unknown) => void;
      EnvHttpProxyAgent: new () => unknown;
    };
    undici.setGlobalDispatcher(new undici.EnvHttpProxyAgent());
    console.log(
      "[proxyAgent] 已启用环境代理",
    );
  } catch (e) {
    console.warn("[proxyAgent] 重装代理 dispatcher 失败:", (e as Error).message);
  }
}
