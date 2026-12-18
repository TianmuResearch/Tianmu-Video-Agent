/**
 * 对话分享：把一通对话冻结成一份公开只读快照，任何人凭链接可看，不分租户。
 *
 * 一份分享 = 一个文件 `data/shares/<token>.json`，而不是一个中心 shares.json：
 * 单条轨迹动辄几百 KB，塞进一个大文件后每次读写都要全量解析。
 *
 * **快照语义**：分享那一刻把 readTurns() 的结果整份存下来。之后原会话继续聊、
 * 甚至整条删掉，都不影响已发出去的链接。
 *
 * ⚠️ 安全：没有撤销机制，**token 的熵就是唯一防线**。所以
 *   - token 用 randomBytes(16) → 32 位十六进制，不可猜；
 *   - 任何按 token 取文件的地方都先跑 TOKEN 正则，挡目录穿越；
 *   - 建分享的接口在 /api/* 内（要鉴权），tenantId 只能来自服务端的身份上下文，
 *     绝不接受客户端传入——否则等于开放任意租户读取。
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { dataDir, REPO_ROOT } from "./paths.js";
import type { RecoveredTurn } from "./eventLog.js";

/** 函数而非常量：数据根可由 TIANMU_DATA_DIR 覆盖（见 paths.dataDir 的说明） */
const sharesDir = () => join(dataDir(), "shares");

/** 随仓库分发的精选分享目录。运行时生成的分享保存在工作区数据目录。 */
export const CURATED_SHARES_DIR = join(REPO_ROOT, ".pi", "shares");
/** 32 位十六进制；同时是文件名白名单（挡 ../ 与任何非法字符） */
const TOKEN = /^[a-f0-9]{32}$/;

export interface ShareRecord {
  token: string;
  /** 供媒体路由定位 data/tenants/<tenantId>/media；**不对外返回** */
  tenantId: string;
  /** 仅作溯源留存；**不对外返回** */
  sessionId: string;
  title: string;
  agentLabel: string;
  createdAt: number;
  turns: RecoveredTurn[];
}

/** 对外可见的部分：内部标识（租户、会话 id）没必要外泄 */
export type PublicShare = Omit<ShareRecord, "tenantId" | "sessionId">;

/** 候选路径：本机运行产物优先，回落到仓库精选。两处都走 TOKEN 正则挡目录穿越 */
function shareFiles(token: string): string[] {
  if (!TOKEN.test(token)) return [];
  return [join(sharesDir(), `${token}.json`), join(CURATED_SHARES_DIR, `${token}.json`)];
}

/** 建一份分享，返回 token。turns 由调用方用 readTurns(tenantId, sessionId) 取好传入。 */
export function createShare(input: Omit<ShareRecord, "token" | "createdAt">): string {
  const token = randomBytes(16).toString("hex");
  const rec: ShareRecord = { ...input, token, createdAt: Date.now() };
  const dir = sharesDir();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${token}.json`), JSON.stringify(rec), "utf8");
  return token;
}

/** 读一份分享；token 非法/不存在/文件坏了都返回 null（一律当 404，不区分，免得成探测口） */
export function readShare(token: string): ShareRecord | null {
  for (const f of shareFiles(token)) {
    if (!existsSync(f)) continue;
    try {
      const rec = JSON.parse(readFileSync(f, "utf8")) as ShareRecord;
      if (rec && typeof rec.tenantId === "string" && Array.isArray(rec.turns)) return rec;
    } catch {
      // 坏文件不中断查找：本机那份写坏了，仓库精选那份还能用
    }
  }
  return null;
}

/** 去掉内部标识后的对外视图 */
export function toPublic(rec: ShareRecord): PublicShare {
  const { tenantId: _t, sessionId: _s, ...pub } = rec;
  return pub;
}
