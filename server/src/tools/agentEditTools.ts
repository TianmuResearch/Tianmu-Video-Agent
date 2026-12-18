/**
 * 租户边界见 agentDefShared.ts 顶部：tenantId 一律来自会话身份，不是工具参数。
 *
 * 【为什么 update 必须先读再合并】saveAgent 是**整体覆盖**语义（它按 SaveAgentInput
 * 重建整个 AgentDef，systemPrompt 为空还会被替换成新建模板）。若把模型给的零散字段
 * 直接丢进去，只改个名字就会把角色提示词冲成模板、技能/工具集退回"跟随全部"。
 * 所以这里 requireAgent 读当前定义 → 只覆盖显式给了的字段 → 再整体写回。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { saveAgent, THINKING_LEVELS, DEFAULT_THINKING, BUILTIN_AGENT_IDS } from "../agenthub.js";
import {
  FOLLOW_ALL,
  VIDEO_BACKENDS,
  assertInstalled,
  describeNames,
  installedSkillNames,
  normalizeNames,
  requireAgent,
} from "./agentDefShared.js";

export interface AgentEditConfig {
  getTenantId: () => string | undefined;
  /** 本租户**已装**的工具名（toolhub 注入，避免循环 import） */
  installedToolNames: (tenantId?: string) => string[];
}

// ─────────────────────────── get_agent ───────────────────────────

export function createGetAgentTool(config: AgentEditConfig) {
  return defineTool({
    name: "get_agent",
    label: "查看智能体配置",
    description:
      "读出本租户某个智能体的完整配置：角色提示词全文、技能集、工具集、模型、思考档位与采样温度。" +
      "改一个已有智能体前**必须**先调它——不看原文就改，等于把用户攒下来的提示词凭记忆重写一遍。",
    promptSnippet: "get_agent: 读一个智能体的完整配置",
    promptGuidelines: [
      "要改某个体、或用户问“它现在是怎么配的”时先调这个；智能体清单（有哪些 id）用 list_capabilities 看。",
      "拿到提示词全文后，按用户要求做**最小改动**，不要顺手重写无关段落。",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "智能体 id（见 list_capabilities 的智能体清单）。" }),
    }),

    async execute(_toolCallId, params) {
      const tenantId = config.getTenantId();
      const def = requireAgent(tenantId, (params.id ?? "").trim());
      return {
        content: [
          {
            type: "text",
            text: [
              `id: ${def.id}`,
              `名称: ${def.label}`,
              `类型: ${def.builtin ? "内置体（可改不可删）" : "租户自建体"}`,
              describeNames(def.skills, "技能"),
              describeNames(def.tools, "工具"),
              `模型: ${def.model ?? "（跟随全局默认）"}`,
              `思考档位: ${def.thinkingLevel ?? `（默认 ${DEFAULT_THINKING}）`}`,
              `采样温度: ${def.temperature ?? "（不设，用服务端默认）"}`,
              `视频后端: ${def.videoBackend ?? "（跟随全局默认）"}`,
              "",
              "角色提示词全文：",
              "---",
              def.systemPrompt,
              "---",
            ].join("\n"),
          },
        ],
        details: { id: def.id },
      };
    },
  });
}

// ────────────────────────── update_agent ─────────────────────────

export function createUpdateAgentTool(config: AgentEditConfig) {
  return defineTool({
    name: "update_agent",
    label: "修改智能体",
    description:
      "改本租户某个已有智能体的配置（改名/换提示词/调技能集或工具集/换模型或思考档位）。" +
      "**只改你显式给的字段**，没给的保持原样。调用前先用 get_agent 读原配置，并把改动点跟用户确认。" +
      "内置体也能改（会落一份租户覆盖文件）。",
    promptSnippet: "update_agent: 改一个已有智能体",
    promptGuidelines: [
      "先 get_agent 读原配置 → 把「改哪几处、改成什么」讲清并确认 → 再调这个工具，只传要改的字段。",
      "改提示词时给完整新全文（这个字段是整体替换，不是追加），并尽量保留用户原有的表述。",
      "skills/tools 是整体替换：想在原有基础上加一个，要把原名单连同新项一起传全。传 [\"*\"] = 跟随租户已装全部，传 [] = 一个都不给。",
      "改内置体会生成租户覆盖文件，此后仓库里更新 .pi/agenthub/<id>/system.md 就不再对本租户生效——改之前提醒用户这一点。",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "要改的智能体 id。" }),
      label: Type.Optional(Type.String({ description: "新名称。不改就别传。" })),
      systemPrompt: Type.Optional(
        Type.String({ description: "新的角色提示词**全文**（整体替换，不是追加）。不改就别传。" }),
      ),
      skills: Type.Optional(
        Type.Array(Type.String(), {
          description: `新的技能名单（整体替换，必须是已装的）。["${FOLLOW_ALL}"] = 跟随租户已装全部；[] = 不给任何技能。不改就别传。`,
        }),
      ),
      tools: Type.Optional(
        Type.Array(Type.String(), {
          description: `新的工具名单（整体替换，必须是已装的）。["${FOLLOW_ALL}"] = 跟随租户已装全部；[] = 只留基座 read/ls/find。不改就别传。`,
        }),
      ),
      model: Type.Optional(
        Type.String({
          description: "新的对话模型规格串 `<provider>/<modelId>`。传空字符串 = 清空、回到全局默认。不改就别传。",
        }),
      ),
      thinkingLevel: Type.Optional(
        Type.String({
          description: `新的思考档位：${THINKING_LEVELS.join(" / ")}。传空字符串 = 回到默认 ${DEFAULT_THINKING}。不改就别传。`,
        }),
      ),
      temperature: Type.Optional(
        Type.Union([Type.Number({ minimum: 0, maximum: 2 }), Type.Null()], {
          description:
            "新的采样温度 0~2。**传 null = 清空**、回到「不设」（请求里不带这个字段，用服务端默认）。" +
            "不改就别传。注意 0 是合法值不是清空。",
        }),
      ),
      videoBackend: Type.Optional(
        Type.String({
          description: `新的视频后端：${VIDEO_BACKENDS.join(" / ")}。传空字符串 = 回到全局默认。不改就别传。`,
        }),
      ),
    }),

    async execute(_toolCallId, params) {
      const tenantId = config.getTenantId();
      const id = (params.id ?? "").trim();
      const cur = requireAgent(tenantId, id);

      const skills = normalizeNames(params.skills);
      const tools = normalizeNames(params.tools);
      assertInstalled(skills ?? undefined, installedSkillNames(tenantId), "技能");
      assertInstalled(tools ?? undefined, config.installedToolNames(tenantId), "工具");

      const label = params.label === undefined ? cur.label : params.label.trim();
      if (!label) throw new Error("名称(label)不能改成空。");
      const systemPrompt = params.systemPrompt === undefined ? cur.systemPrompt : params.systemPrompt.trim();
      if (!systemPrompt) {
        throw new Error("角色提示词(systemPrompt)不能改成空——留空会被替换成新建模板，这几乎不是用户想要的。");
      }

      const model = params.model === undefined ? cur.model : params.model.trim();
      if (model && !model.includes("/")) {
        throw new Error(`模型规格串要写成 <provider>/<modelId>（如 openrouter/z-ai/glm-5.2），收到：${model}`);
      }
      const thinking = params.thinkingLevel === undefined ? cur.thinkingLevel : params.thinkingLevel.trim();
      if (thinking && !THINKING_LEVELS.includes(thinking)) {
        throw new Error(`思考档位只能是 ${THINKING_LEVELS.join(" / ")}，收到：${thinking}`);
      }
      const backend = params.videoBackend === undefined ? cur.videoBackend : params.videoBackend.trim();
      /**
       * temperature 有**三态**，不能照搬别的字段那套 `x || undefined`：
       *   没传    → 保持原值
       *   传 null → 清空（回到「不设」，请求里不带这个字段）
       *   传数字  → 用它（0 是合法值，会被 `||` 吃掉，所以必须显式判 null/undefined）
       */
      const temperature =
        params.temperature === undefined ? cur.temperature : (params.temperature ?? undefined);

      // 没给的字段一律回填当前值：saveAgent 是整体覆盖，漏一个就会被重置
      const def = saveAgent(tenantId, {
        id,
        label,
        systemPrompt,
        skills: skills === undefined ? cur.skills : skills,
        tools: tools === undefined ? cur.tools : tools,
        model: model || undefined,
        thinkingLevel: thinking || undefined,
        temperature,
        videoBackend: backend || undefined,
      });

      // 只报真正变了的字段，免得用户对着一堆"没动"的行找改动点
      const changed: string[] = [];
      if (def.label !== cur.label) changed.push(`名称：${cur.label} → ${def.label}`);
      if (def.systemPrompt !== cur.systemPrompt) {
        changed.push(`角色提示词：已替换（${cur.systemPrompt.length} → ${def.systemPrompt.length} 字）`);
      }
      if (JSON.stringify(def.skills) !== JSON.stringify(cur.skills)) changed.push(describeNames(def.skills, "技能"));
      if (JSON.stringify(def.tools) !== JSON.stringify(cur.tools)) changed.push(describeNames(def.tools, "工具"));
      if (def.model !== cur.model) changed.push(`模型：${def.model ?? "全局默认"}`);
      if (def.thinkingLevel !== cur.thinkingLevel) changed.push(`思考档位：${def.thinkingLevel ?? DEFAULT_THINKING}`);
      if (def.temperature !== cur.temperature) {
        changed.push(`采样温度：${def.temperature ?? "不设（用服务端默认）"}`);
      }
      if (def.videoBackend !== cur.videoBackend) changed.push(`视频后端：${def.videoBackend ?? "全局默认"}`);

      const builtinNote =
        BUILTIN_AGENT_IDS.includes(def.id) && def.builtin
          ? "\n⚠️ 这是内置体，改动已落成本租户的覆盖文件：此后仓库里更新 .pi/agenthub/<id>/system.md 不会再对本租户生效（删掉该文件即恢复出厂）。"
          : "";

      return {
        content: [
          {
            type: "text",
            text:
              `已更新智能体「${def.label}」（id: ${def.id}）。\n` +
              (changed.length ? `改动：\n- ${changed.join("\n- ")}` : "（各字段与原值相同，没有实际改动）") +
              builtinNote +
              "\n配置对**新开的对话**立即生效；已在进行的对话需新开一轮。",
          },
        ],
        details: { id: def.id, changed: changed.length },
      };
    },
  });
}
