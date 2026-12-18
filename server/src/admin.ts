import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Context } from "hono";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { SKILLHUB_DIR, tenantPaths } from "./agent.js";
import { dataDir } from "./paths.js";

/** 函数而非常量：数据根可由 TIANMU_DATA_DIR 覆盖，常量会在 env 加载前定死（见 paths.dataDir） */
const tenantsRoot = () => join(dataDir(), "tenants");
export function isAdmin(_c: Context): boolean {
  return process.env.LOCAL_ADMIN === "1";
}

const VALID = /^[A-Za-z0-9_.-]+$/; // 防目录穿越

export function listTenants(): string[] {
  const root = tenantsRoot();
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && VALID.test(d.name))
    .map((d) => d.name)
    .sort();
}

/** 每租户概览：技能数 / 会话数 / 最近活跃 */
export function tenantOverview(): Array<{ tenantId: string; skillCount: number; sessionCount: number; lastActive: number }> {
  return listTenants().map((t) => {
    const tp = tenantPaths(t);
    const skillCount = existsSync(tp.skills)
      ? readdirSync(tp.skills, { withFileTypes: true }).filter((d) => d.isDirectory()).length
      : 0;
    let sessionCount = 0;
    let lastActive = 0;
    if (existsSync(tp.sessions)) {
      for (const f of readdirSync(tp.sessions)) {
        if (!f.endsWith(".jsonl")) continue;
        sessionCount++;
        const m = statSync(join(tp.sessions, f)).mtimeMs;
        if (m > lastActive) lastActive = m;
      }
    }
    return { tenantId: t, skillCount, sessionCount, lastActive };
  });
}

/** 所有技能：中心技能库 + 各租户已安装/自建 */
export function allSkills(): Array<{ tenant: string; name: string; description: string }> {
  const out: Array<{ tenant: string; name: string; description: string }> = [];
  const pull = (tenant: string, dir: string) => {
    if (!existsSync(dir)) return;
    try {
      for (const s of loadSkillsFromDir({ dir, source: "project" }).skills) {
        out.push({ tenant, name: s.name, description: s.description ?? "" });
      }
    } catch {
      /* 忽略解析失败的目录 */
    }
  };
  pull("(技能库)", SKILLHUB_DIR);
  for (const t of listTenants()) pull(t, tenantPaths(t).skills);
  return out;
}

interface SessionMeta {
  tenant: string;
  file: string;
  sessionId: string;
  mtime: number;
  model: string;
  msgCount: number;
  preview: string; // 首条用户消息摘要
}

function firstText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const t = content.find((p: any) => p?.type === "text" && typeof p.text === "string") as any;
    return t?.text ?? "";
  }
  return "";
}

/** 跨租户会话列表（可按 tenant 过滤），新→旧 */
export function allSessions(tenantFilter?: string): SessionMeta[] {
  const out: SessionMeta[] = [];
  for (const t of listTenants()) {
    if (tenantFilter && t !== tenantFilter) continue;
    const tp = tenantPaths(t);
    if (!existsSync(tp.sessions)) continue;
    for (const f of readdirSync(tp.sessions)) {
      // 排掉 `.events.jsonl`：那是 SSE 事件旁车（断线重放/分享用），不含模型消息。
      // 不排的话列表里一半是点开只有 "model=? / 0 条消息" 的空壳，
      // 而且它的"sessionId"会被当成文件名（带 .events.jsonl 后缀），拿去分享必然 404。
      if (!f.endsWith(".jsonl") || f.endsWith(".events.jsonl")) continue;
      const p = join(tp.sessions, f);
      const st = statSync(p);
      let model = "?";
      let msgCount = 0;
      let sessionId = f;
      let preview = "";
      try {
        for (const line of readFileSync(p, "utf8").trim().split("\n")) {
          let j: any;
          try {
            j = JSON.parse(line);
          } catch {
            continue;
          }
          if (j.type === "session") sessionId = j.id ?? sessionId;
          else if (j.type === "model_change") model = `${j.provider}/${j.modelId}`;
          else if (j.type === "message" && j.message?.role) {
            msgCount++;
            if (!preview && j.message.role === "user") preview = firstText(j.message.content).slice(0, 60);
          }
        }
      } catch {
        /* 跳过损坏文件 */
      }
      out.push({ tenant: t, file: f, sessionId, mtime: st.mtimeMs, model, msgCount, preview });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

/** 单会话完整轨迹（含系统提示 sidecar + 消息） */
export function sessionDetail(
  tenant: string,
  file: string,
): { tenant: string; sessionId: string; model: string; systemPrompt?: string; messages: Array<{ role: string; text: string; tools: string[] }> } | null {
  if (!VALID.test(tenant) || !/^[A-Za-z0-9_.\-:]+\.jsonl$/.test(file)) return null; // 防穿越
  const tp = tenantPaths(tenant);
  const p = join(tp.sessions, file);
  if (!existsSync(p)) return null;
  let model = "?";
  let sessionId = file;
  const messages: Array<{ role: string; text: string; tools: string[] }> = [];
  for (const line of readFileSync(p, "utf8").trim().split("\n")) {
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    if (j.type === "session") sessionId = j.id ?? sessionId;
    else if (j.type === "model_change") model = `${j.provider}/${j.modelId}`;
    else if (j.type === "message" && j.message?.role) {
      const content = j.message.content;
      const tools: string[] = [];
      if (Array.isArray(content)) {
        for (const part of content as any[]) {
          const nm = part?.name || part?.toolName;
          if ((part?.type === "tool_use" || part?.type === "tool_call" || part?.type === "toolCall") && nm) tools.push(nm);
        }
      }
      messages.push({ role: j.message.role, text: firstText(content), tools });
    }
  }
  const spFile = join(tp.sessions, `${sessionId}.system.txt`);
  const systemPrompt = existsSync(spFile) ? readFileSync(spFile, "utf8") : undefined;
  return { tenant, sessionId, model, systemPrompt, messages };
}
