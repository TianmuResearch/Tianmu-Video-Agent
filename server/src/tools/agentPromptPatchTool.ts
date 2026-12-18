/** 在已有提示词中精确替换目标片段，保留其余内容。 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { saveAgent } from "../agenthub.js";
import { requireAgent, type AgentEditConfigLike } from "./agentDefShared.js";

/**
 * 报错时给一段上下文，帮调用方自己找到差异（多半是空白/换行/全半角对不上）。
 *
 * 探针**必须取首行**（而不是前 N 个字符）：这个提示最该派上用场的场景就是
 * 「换行或空白对不上」，而跨行的探针本身就含着那处差异，一样找不到——
 * 等于在最需要线索的时候只会说「整段记错了」。逐级退到更短的前缀兜底。
 */
function locateHint(prompt: string, old: string): string {
  const probes = [
    old.split(/\r?\n/)[0].trim(), // 首行：不含换行，空白差异不会带进探针
    old.trim().slice(0, 12),
  ].filter((p) => p.length >= 4);
  for (const probe of probes) {
    const at = prompt.indexOf(probe);
    if (at < 0) continue;
    const near = prompt.slice(Math.max(0, at - 40), at + old.length + 40);
    return (
      "开头能对上、整段对不上，差异多半在空白、换行或全半角标点。" +
      `提示词里那一带的原文是：\n---\n${near}\n---\n请从这里原样复制。`
    );
  }
  return "提示词里连它的开头都找不到，多半是记错了原文，请先 get_agent 读回全文再照抄。";
}

export function createPatchAgentPromptTool(config: AgentEditConfigLike) {
  return defineTool({
    name: "patch_agent_prompt",
    label: "微调智能体提示词",
    description:
      "对某个智能体的角色提示词做**精确字符串替换**：只改你指定的那一段，其余原样不动。" +
      "改提示词优先用它，不要用 update_agent 重吐全文——长提示词重写一遍又慢又贵，" +
      "还容易顺手改到没让你动的段落。" +
      "old_string 必须与原文逐字符一致（含空白换行），默认要求全文只命中一处。",
    promptSnippet: "patch_agent_prompt: 精确替换智能体提示词里的一段（改一句话就只动一句）",
    promptGuidelines: [
      "先 get_agent 读回提示词全文，从里面**原样复制** old_string，不要凭记忆写。",
      "改动点跟用户确认后再调；一次只改一处语义，多处不相关的改动分多次调用。",
      "报「命中多处」时不要改用 replace_all 蒙混过去——那会把你没看过的地方一起改掉。正确做法是把 old_string 往前后各扩几行、直到唯一。",
      "要整份重写（换风格、大改结构）才用 update_agent；改一句话、加一条规则、删一段，都用这个。",
    ],
    parameters: Type.Object({
      id: Type.String({ description: "要改的智能体 id。" }),
      old_string: Type.String({
        description:
          "被替换的原文，必须与提示词里**逐字符一致**（含空白与换行）。从 get_agent 的输出里原样复制。" +
          "为保证唯一，尽量多带上下文（前后各一两行）。",
      }),
      new_string: Type.String({
        description: "替换成的新内容。传空字符串 = 删掉这一段。必须与 old_string 不同。",
      }),
      replace_all: Type.Optional(
        Type.Boolean({
          description:
            "命中多处时是否全部替换。默认 false = 命中多处直接报错（避免改到没看过的地方）。" +
            "只有在确认「这个词在全文各处都要一起改」时才设 true。",
        }),
      ),
    }),

    async execute(_toolCallId, params) {
      const tenantId = config.getTenantId();
      const id = (params.id ?? "").trim();
      const cur = requireAgent(tenantId, id);
      const { old_string: oldStr, new_string: newStr } = params;

      if (!oldStr) throw new Error("old_string 不能为空——要整份替换请用 update_agent。");
      if (oldStr === newStr) throw new Error("new_string 和 old_string 一样，这次调用什么都不会改。");

      const prompt = cur.systemPrompt;
      // split 数-1 就是出现次数，且不用担心正则元字符转义
      const hits = prompt.split(oldStr).length - 1;
      if (hits === 0) {
        throw new Error(`在「${cur.label}」的提示词里没找到 old_string。${locateHint(prompt, oldStr)}`);
      }
      if (hits > 1 && !params.replace_all) {
        throw new Error(
          `old_string 在提示词里出现了 ${hits} 次，无法确定改哪一处。` +
            "请把它往前后各扩几行直到只命中一处；确实要全改再传 replace_all=true。",
        );
      }

      const next = params.replace_all
        ? prompt.split(oldStr).join(newStr)
        : prompt.replace(oldStr, newStr);
      if (!next.trim()) {
        throw new Error("改完提示词会变成空——saveAgent 会把空提示词替换成新建模板，这几乎不是你想要的。");
      }

      // 其余字段一律回填当前值：saveAgent 是整体覆盖，漏一个就会被重置
      const def = saveAgent(tenantId, {
        id,
        label: cur.label,
        systemPrompt: next,
        skills: cur.skills,
        tools: cur.tools,
        model: cur.model,
        thinkingLevel: cur.thinkingLevel,
        temperature: cur.temperature,
        videoBackend: cur.videoBackend,
      });

      const delta = def.systemPrompt.length - prompt.length;
      const sign = delta > 0 ? `+${delta}` : String(delta);
      return {
        content: [
          {
            type: "text",
            text:
              `已改「${def.label}」的提示词：替换 ${params.replace_all ? `${hits} 处` : "1 处"}，` +
              `全文 ${prompt.length} → ${def.systemPrompt.length} 字（${sign}）。\n` +
              `- 原文：${JSON.stringify(oldStr.slice(0, 120))}${oldStr.length > 120 ? "…" : ""}\n` +
              `- 改为：${newStr ? `${JSON.stringify(newStr.slice(0, 120))}${newStr.length > 120 ? "…" : ""}` : "（删除）"}\n` +
              "在线会话已按新定义重载，下一条消息生效。",
          },
        ],
        details: {},
      };
    },
  });
}
