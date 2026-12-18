/**
 * 统一从「仓库根」加载 .env（无论进程 cwd 是 server/ 还是仓库根）。
 * 必须在任何读取 process.env 的模块之前 import。
 */
import { config } from "dotenv";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// server/src/env.ts -> ../../  |  server/dist/env.js -> ../../
const repoRoot = resolve(here, "..", "..");

config({ path: resolve(repoRoot, ".env") });
