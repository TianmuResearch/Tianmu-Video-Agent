/**
 * 受限 ls / find 工具：与 safeRead 共用同一套白名单目录守卫。
 * 补 read 的空白——read 只能按已知路径读，ls/find 让 agent「发现」资产：
 * 共享 sfx/bgm 音效库、跨会话的旧素材等。守卫保证不越界、不泄露 .env/密钥。
 *
 * 注意：pi 默认 ls/find operations 会从 cwd 无限制遍历（含 .env、别租户），
 * 所以必须传自定义 operations 在每次访问前 guard，否则等于开了越权读目录的口子。
 */
import { existsSync } from "node:fs";
import { glob as fsGlob, readdir as fsReaddir, stat as fsStat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { createFindToolDefinition, createLsToolDefinition } from "@earendil-works/pi-coding-agent";

const DENY_EXT = new Set([".key", ".pem", ".pfx", ".p12"]);
/** .env* / 密钥证书：即便落在白名单目录内，也不列进结果，避免泄露文件名 */
const isSensitiveName = (base: string) => base.startsWith(".env") || DENY_EXT.has(extname(base).toLowerCase());

function makeGuard(allowedRoots: string[]) {
  const roots = allowedRoots.map((r) => resolve(r));
  const inScope = (abs: string): boolean => {
    const p = resolve(abs);
    return roots.some((root) => p === root || p.startsWith(root + sep));
  };
  const guard = (abs: string): void => {
    if (!inScope(abs)) {
      throw new Error(`拒绝访问：路径不在允许范围内（${resolve(abs)}）——仅可列/搜技能、参考、媒体目录`);
    }
  };
  return { inScope, guard };
}

/** 受限 ls：只准列白名单目录；结果里滤掉 .env/密钥文件名 */
export function createSafeLsTool(cwd: string, allowedRoots: string[]) {
  const { guard } = makeGuard(allowedRoots);
  return createLsToolDefinition(resolve(cwd), {
    operations: {
      exists: (abs: string) => {
        guard(abs);
        return existsSync(abs);
      },
      stat: async (abs: string) => {
        guard(abs);
        return fsStat(abs);
      },
      readdir: async (abs: string) => {
        guard(abs);
        return (await fsReaddir(abs)).filter((n) => !isSensitiveName(n));
      },
    },
  });
}

/** 受限 find：搜索基准目录须在白名单内；每条命中再校验在白名单内（挡 ../ 逃逸），滤掉敏感文件 */
export function createSafeFindTool(cwd: string, allowedRoots: string[]) {
  const { inScope, guard } = makeGuard(allowedRoots);
  return createFindToolDefinition(resolve(cwd), {
    operations: {
      exists: (abs: string) => {
        guard(abs);
        return existsSync(abs);
      },
      glob: async (pattern: string, searchCwd: string, opts: { ignore: string[]; limit: number }) => {
        guard(searchCwd);
        const out: string[] = [];
        for await (const entry of fsGlob(pattern, { cwd: searchCwd })) {
          const abs = resolve(searchCwd, entry);
          if (!inScope(abs)) continue; // 白名单外（含 ../ 越界）一律丢弃
          if (isSensitiveName(abs.split(sep).pop() ?? "")) continue;
          out.push(abs);
          if (out.length >= opts.limit) break;
        }
        return out;
      },
    },
  });
}
