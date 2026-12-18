/**
 * 路径常量（叶子模块，不 import 任何本项目模块）。
 * 独立出来是为了断开 agent.ts ↔ skillhub.ts 的循环依赖：
 * ESM 循环里被先加载方的顶层 const 会处于 TDZ，直接互相 import 会在启动时炸。
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
/** 仓库根：server/src -> ../../  |  server/dist -> ../../ */
export const REPO_ROOT = resolve(__dirname, "..", "..");

/** 中心技能库（共享只读，租户按需安装；刻意不叫 .pi/skills——那是 pi 会自动发现的目录） */
export const SKILLHUB_DIR = resolve(REPO_ROOT, ".pi", "skillhub");
/** 系统参考资料（共享只读，如类目生成策略兜底） */
export const SYSTEM_REFERENCES_DIR = resolve(REPO_ROOT, ".pi", "references");

/**
 * 内置智能体定义库：`<id>/agent.json`（配置）+ `<id>/system.md`（提示词正文）。
 *
 * 为什么不放在 `data/` 下：`dataDir()` 可被 `TIANMU_DATA_DIR` 指到仓库外的挂载盘，
 * 内置体会跟着一起消失。这里按 REPO_ROOT 拼死，跟着代码走。
 * ⚠️ 跟着代码走也意味着**镜像里必须有**——Dockerfile 要显式 COPY 这个目录。
 */
export const AGENTHUB_DIR = resolve(REPO_ROOT, ".pi", "agenthub");

/**
 * 运行时数据根（租户数据、分享、用量统计都在它下面）。默认 `<repo>/data`，
 * 用 `TIANMU_DATA_DIR` 覆盖——线上把 NAS 挂到该路径即可，本地开发不用改任何东西。
 *
 * 刻意做成**函数而非顶层常量**：常量会依赖"env.js 必须先于本模块求值"这条隐式顺序，
 * 哪个入口忘了 `import "./env.js"` 就会静默拿到默认值、写错地方。函数每次现读，没有这个坑。
 * 本模块是叶子（不 import 任何项目模块以断 ESM 循环），所以直接读 process.env 而非 env() 助手。
 */
export function dataDir(): string {
  // 相对值按**仓库根**解析（与 MEDIA_DIR 一致）：npm -w server run xxx 的 cwd 是 server/，
  // 按 cwd 解析会让同一个配置在不同入口指向不同目录。绝对值 resolve 原样返回。
  return resolve(REPO_ROOT, (process.env.TIANMU_DATA_DIR ?? "").trim() || "data");
}

/** 租户数据根：<dataDir>/tenants/<tenantId>/{skills,sessions,media}（A2 命名空间隔离） */
export function tenantPaths(tenantId?: string): {
  base: string;
  skills: string;
  sessions: string;
  media: string;
} {
  const id = tenantId && /^[A-Za-z0-9_.-]+$/.test(tenantId) ? tenantId : "default";
  const base = resolve(dataDir(), "tenants", id);
  return {
    base,
    skills: join(base, "skills"),
    sessions: join(base, "sessions"),
    media: join(base, "media"),
  };
}
