/**
 * 会话记忆存储 —— append-only JSONL，按租户隔离。
 *
 * 沿用仓库既有做法（eventLog.ts 也是 append-only JSONL），不引数据库：
 * 记忆条目少、读多写少，一次全读再过滤足够；换成 DB 会给部署多一个依赖。
 *
 * 落盘：data/tenants/<t>/memory/<scope>.jsonl
 *
 * **没有向量检索。** search 是关键词打分（子串命中 + 重要度 + 新近度）。
 * 这一点在工具描述里如实写明——假装有语义检索，模型会以为"搜不到就是没有"，
 * 从而跳过本该追问的步骤。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { tenantPaths } from "./paths.js";

export type MemScope = "task" | "agent" | "session" | "user";
export const SCOPES: MemScope[] = ["task", "agent", "session", "user"];

export interface MemoryItem {
  id: string;
  ts: number;
  scope: MemScope;
  /** fact / preference / instruction / persona */
  type: string;
  importance: number;
  content: string;
  /** 写入时的会话与智能体，供 session/task/agent 作用域过滤 */
  sessionId?: string;
  agentId?: string;
}

function memDir(tenantId?: string): string {
  const d = join(tenantPaths(tenantId).base, "memory");
  mkdirSync(d, { recursive: true });
  return d;
}

const SAFE = /^[A-Za-z0-9_.-]+$/;

function file(tenantId: string | undefined, scope: MemScope): string {
  return join(memDir(tenantId), `${scope}.jsonl`);
}

export function writeMemory(
  tenantId: string | undefined,
  item: Omit<MemoryItem, "id" | "ts">,
): MemoryItem {
  if (!SCOPES.includes(item.scope)) throw new Error(`scope 只能是 ${SCOPES.join("/")}，收到：${item.scope}`);
  if (!item.content?.trim()) throw new Error("content 不能为空");
  const full: MemoryItem = { ...item, id: `m_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`, ts: Date.now() };
  appendFileSync(file(tenantId, item.scope), JSON.stringify(full) + "\n", "utf8");
  return full;
}

function readScope(tenantId: string | undefined, scope: MemScope): MemoryItem[] {
  const f = file(tenantId, scope);
  if (!existsSync(f)) return [];
  const out: MemoryItem[] = [];
  for (const line of readFileSync(f, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as MemoryItem);
    } catch {
      /* 半行（进程被杀）跳过 */
    }
  }
  return out;
}

export function getMemory(tenantId: string | undefined, id: string): MemoryItem | null {
  for (const s of SCOPES) {
    const hit = readScope(tenantId, s).find((m) => m.id === id);
    if (hit) return hit;
  }
  return null;
}

/**
 * 关键词打分检索。
 * - 命中：query 按空白与常见标点切片，逐片做**子串**匹配（中文没有分词，切片+子串最稳）
 * - 排序：命中片数 > 重要度 > 新近度
 */
export function searchMemory(
  tenantId: string | undefined,
  query: string,
  opts: { scope?: MemScope | "all"; topK?: number; sessionId?: string; agentId?: string } = {},
): MemoryItem[] {
  const scopes: MemScope[] = opts.scope && opts.scope !== "all" ? [opts.scope] : SCOPES;
  const parts = query.split(/[\s,，。、;；:：?？!！]+/).map((p) => p.trim()).filter((p) => p.length >= 1);
  const rows: { m: MemoryItem; hits: number }[] = [];
  for (const s of scopes) {
    for (const m of readScope(tenantId, s)) {
      // session/task 作用域只看本会话；agent 作用域只看本体——否则会串到别的会话去
      if ((m.scope === "session" || m.scope === "task") && opts.sessionId && m.sessionId !== opts.sessionId) continue;
      if (m.scope === "agent" && opts.agentId && m.agentId !== opts.agentId) continue;
      const hits = parts.filter((p) => m.content.includes(p)).length;
      if (hits || !parts.length) rows.push({ m, hits });
    }
  }
  rows.sort((a, b) => b.hits - a.hits || (b.m.importance ?? 5) - (a.m.importance ?? 5) || b.m.ts - a.m.ts);
  return rows.slice(0, Math.max(1, opts.topK ?? 5)).map((r) => r.m);
}

// ───────────────── 任务画布（mermaid） ─────────────────

function canvasFile(tenantId: string | undefined, sessionId: string): string {
  const id = SAFE.test(sessionId) ? sessionId : "default";
  return join(memDir(tenantId), `canvas-${id}.mmd`);
}

export function readCanvas(tenantId: string | undefined, sessionId: string): string {
  const f = canvasFile(tenantId, sessionId);
  return existsSync(f) ? readFileSync(f, "utf8") : "";
}

export function writeCanvas(tenantId: string | undefined, sessionId: string, mermaid: string): void {
  // 画布是**整体替换**（不是追加）：它表示"当前任务状态"，追加会变成一堆过期快照
  writeFileSync(canvasFile(tenantId, sessionId), mermaid, "utf8");
}
