/**
 * list_capabilities —— 列出「本租户当前装了哪些技能与工具」+ 可选对话模型。
 *
 * 依赖注入而非直接 import toolhub：本模块由 toolhub 创建，直接 import 会成环。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { listAgents } from "../agenthub.js";
import { MODEL_OPTIONS, DEFAULT_MODEL_SPEC } from "../models.js";
import { listHub, listInstalled } from "../skillhub.js";

/** 一条工具的展示信息（由 toolhub 注入，避免循环 import） */
export interface CapabilityTool {
  name: string;
  label: string;
  description: string;
  group: string;
  installed: boolean;
}

export interface ListCapabilitiesConfig {
  getTenantId: () => string | undefined;
  /** 工具目录**全量**（含未装的：要能装，就得先看得见）；由 toolhub.listTools 注入 */
  allTools: (tenantId?: string) => CapabilityTool[];
}

/** 描述截断：技能 description 常有整段（distill-skill 那条上百字），全量铺开纯烧 token */
function brief(s: string | undefined, max = 140): string {
  const one = (s ?? "").replace(/\s+/g, " ").trim();
  if (!one) return "（无描述）";
  return one.length > max ? `${one.slice(0, max)}…` : one;
}

export function createListCapabilitiesTool(config: ListCapabilitiesConfig) {
  return defineTool({
    name: "list_capabilities",
    label: "查看可用技能与工具",
    description:
      "列出本租户的全部可配置项：已有智能体清单、已装/未装技能、已装/未装工具、可选对话模型。" +
      "改配置前**必须**先调用它——臆造的技能/工具名会被静默过滤，导致智能体缺能力。",
    promptSnippet: "list_capabilities: 查本租户智能体、技能、工具库存",
    promptGuidelines: [
      "设计或修改智能体的技能集/工具集之前先调用一次，不要凭印象写名字。",
      "只有**已装**的才能给智能体（会与已装取交集）；标了「未装」的要先用 manage_installs 装上。",
      "要读某个智能体的完整配置（提示词全文）用 get_agent，这里只给摘要。",
    ],
    parameters: Type.Object({}),

    async execute() {
      const tenantId = config.getTenantId();
      const installed = listInstalled(tenantId ?? "default");
      const installedNames = new Set(installed.map((s) => s.name));
      const tools = config.allTools(tenantId);

      const lines: string[] = [];

      // ── 本租户智能体清单（改/删的对象；提示词全文走 get_agent）──
      const agents = listAgents(tenantId);
      lines.push(`## 本租户智能体（${agents.length}）`);
      for (const a of agents) {
        const kind = a.builtin ? "内置" : "自建";
        const sk = a.skills === null ? "技能=跟随已装" : `技能=${a.skills.length ? a.skills.join("/") : "无"}`;
        const tl = a.tools === null ? "工具=跟随已装" : `工具=${a.tools.length ? a.tools.join("/") : "无"}`;
        lines.push(`- ${a.id}（${a.label}，${kind}）：${sk}；${tl}${a.model ? `；模型=${a.model}` : ""}`);
      }

      lines.push("", `## 已装技能（${installed.length}）`);
      if (!installed.length) lines.push("（这个租户还没装任何技能）");
      for (const s of installed) {
        const flag = s.kind === "custom" ? "[自建]" : s.kind === "broken" ? "[断链·不可用]" : "";
        lines.push(`- ${s.name}${flag ? ` ${flag}` : ""}：${brief(s.description)}`);
      }

      // 库里有、但该租户没装的：要装就得先看得见
      const notInstalled = listHub().filter((h) => !installedNames.has(h.name));
      if (notInstalled.length) {
        lines.push("", `## 技能库里未装的（${notInstalled.length}，可用 manage_installs 装上）`);
        for (const h of notInstalled) lines.push(`- ${h.name}：${brief(h.description)}`);
      }

      // 按分组聚合，便于按用途整组挑（工具目录本身就是按用途分的组）
      const byGroup = new Map<string, CapabilityTool[]>();
      for (const t of tools) {
        const g = byGroup.get(t.group) ?? [];
        g.push(t);
        byGroup.set(t.group, g);
      }
      const onCount = tools.filter((t) => t.installed).length;
      lines.push("", `## 工具（已装 ${onCount} / 共 ${tools.length}）`);
      for (const [group, list] of byGroup) {
        lines.push(`**${group}**`);
        for (const t of list) {
          lines.push(`- ${t.name}${t.installed ? "" : " [未装]"}（${t.label}）：${brief(t.description)}`);
        }
      }
      lines.push("", "> read/ls/find 是基座工具，常驻不可卸，无需写进智能体的工具集。");

      lines.push("", "## 可选对话模型（不指定则用全局默认）");
      for (const m of MODEL_OPTIONS) {
        lines.push(`- ${m.id}（${m.label}）：${m.note}`);
      }
      lines.push(
        `> 这只是候选，不是白名单：任意 \`<provider>/<modelId>\` 规格串都可填，保存时现场解析校验。默认 ${DEFAULT_MODEL_SPEC}。`,
      );

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        details: { agentCount: agents.length, skillCount: installed.length, toolCount: onCount },
      };
    },
  });
}
