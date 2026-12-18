/**
 * manage_installs / set_skill_tags —— 把「工具和技能 Hub」页面的操作搬进对话。
 * 对应 4 个租户级接口：skillhub install/uninstall、toolhub install/uninstall、skillhub/tags。
 *
 * 租户边界同 agentDefShared.ts：tenantId 取自会话身份，不是工具参数。
 *
 * 【热生效】装卸改的是**租户库存**，当前会话要跟上就得 reload。这里只置 ctx.pendingReload，
 * 由 index.ts 在本轮结束后统一 reload + applyAgentTools（reload 会把 allowed 工具全部重激活，
 * 必须补收窄，否则卸掉的工具会被开回来）。所以装卸结果对**下一条消息**生效，不是当场。
 *
 * 【批量】刻意做成一次调用可传多个名字：用户说"把选品和拆解都装上"本该是一轮的事，
 * 逐个调用会白跑好几个来回。单个失败不阻断其余，最后汇总报告成功与失败。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { TAG_DIMS, installSkill, isCustomSkill, readTags, setTenantSkillTags, uninstallSkill } from "../skillhub.js";

export interface HubAdminConfig {
  getTenantId: () => string | undefined;
  /** 装/卸一个工具（toolhub 注入，避免循环 import） */
  setToolEnabled: (tenantId: string, name: string, on: boolean) => void;
  /** 标记会话待热重载 */
  markReload: () => void;
}

/** 逐个执行，收集成败；返回给模型的文本按「成功/失败」两栏汇总 */
function applyEach(
  names: string[] | undefined,
  action: (name: string) => void,
  okList: string[],
  errList: string[],
): void {
  for (const raw of names ?? []) {
    const name = raw.trim();
    if (!name) continue;
    try {
      action(name);
      okList.push(name);
    } catch (e) {
      errList.push(`${name}（${(e as Error).message}）`);
    }
  }
}

export function createManageInstallsTool(config: HubAdminConfig) {
  return defineTool({
    name: "manage_installs",
    label: "装卸技能与工具",
    description:
      "为本租户安装/卸载技能与工具（等价于「工具和技能 Hub」页面的勾选）。可一次传多个名字。" +
      "装了才进得了智能体的可选范围——智能体的技能/工具集会与「租户已装」取交集。" +
      "改动对下一条消息生效。仅在用户明确要装/卸时调用。",
    promptSnippet: "manage_installs: 为本租户装卸技能与工具",
    promptGuidelines: [
      "先用 list_capabilities 看清库里有什么、已装什么，再决定装卸；一次把要装的都传进来，别一个个来。",
      "卸载是破坏性的（会让依赖它的智能体少一项能力）：卸之前跟用户确认，并说清哪些智能体会受影响。",
      "造新智能体时若发现需要的技能/工具没装，先问用户要不要装上，再继续配置——不要默默跳过、配一个缺能力的体。",
      "read/ls/find 是基座工具，常驻不可卸，别试图卸它们（pi 靠 read 注入 <available_skills>）。",
    ],
    parameters: Type.Object({
      install_skills: Type.Optional(
        Type.Array(Type.String(), { description: "要安装的技能名（中心技能库里的名字，见 list_capabilities 的「技能库」）。" }),
      ),
      uninstall_skills: Type.Optional(
        Type.Array(Type.String(), { description: "要卸载的技能名。只能卸从库装的；租户自建的 custom-* 不能从这里卸。" }),
      ),
      install_tools: Type.Optional(Type.Array(Type.String(), { description: "要安装的工具名。" })),
      uninstall_tools: Type.Optional(Type.Array(Type.String(), { description: "要卸载的工具名（read/ls/find 除外）。" })),
    }),

    async execute(_toolCallId, params) {
      const tenantId = config.getTenantId();
      const tid = tenantId ?? "default";

      const done: string[] = [];
      const failed: string[] = [];
      const sOk: string[] = [];
      const sErr: string[] = [];

      applyEach(params.install_skills, (n) => installSkill(tid, n), sOk, sErr);
      if (sOk.length) done.push(`装上技能：${sOk.join("、")}`);
      failed.push(...sErr.map((e) => `装技能 ${e}`));

      const suOk: string[] = [];
      const suErr: string[] = [];
      applyEach(params.uninstall_skills, (n) => uninstallSkill(tid, n), suOk, suErr);
      if (suOk.length) done.push(`卸掉技能：${suOk.join("、")}`);
      failed.push(...suErr.map((e) => `卸技能 ${e}`));

      const tOk: string[] = [];
      const tErr: string[] = [];
      applyEach(params.install_tools, (n) => config.setToolEnabled(tid, n, true), tOk, tErr);
      if (tOk.length) done.push(`装上工具：${tOk.join("、")}`);
      failed.push(...tErr.map((e) => `装工具 ${e}`));

      const tuOk: string[] = [];
      const tuErr: string[] = [];
      applyEach(params.uninstall_tools, (n) => config.setToolEnabled(tid, n, false), tuOk, tuErr);
      if (tuOk.length) done.push(`卸掉工具：${tuOk.join("、")}`);
      failed.push(...tuErr.map((e) => `卸工具 ${e}`));

      if (!done.length && !failed.length) {
        throw new Error("四个名单都是空的：至少给一项要装或要卸的技能/工具。");
      }
      if (done.length) config.markReload(); // 有实际改动才值得热重载

      return {
        content: [
          {
            type: "text",
            text:
              (done.length ? `已完成：\n- ${done.join("\n- ")}` : "没有任何改动成功。") +
              (failed.length ? `\n\n失败：\n- ${failed.join("\n- ")}` : "") +
              (done.length ? "\n\n改动已生效到租户库存；本轮结束会热重载，你在同一对话发下一条消息即可用。" : ""),
          },
        ],
        details: { changed: done.length, failed: failed.length },
      };
    },
  });
}

export function createSetSkillTagsTool(config: HubAdminConfig) {
  return defineTool({
    name: "set_skill_tags",
    label: "编辑技能标签",
    description:
      "改本租户**自建**技能（custom-*）的四维标签：category 适用品类 / genre 内容体裁 / angle 卖点角度 / av 视听语言。" +
      "标签供剧本库筛选与「做同款」挑选使用。整维替换（给了某维就覆盖该维，没给的维度不动）。" +
      "系统技能（从中心库装的软链）的标签只有管理员能改，这里会被拒。",
    promptSnippet: "set_skill_tags: 改自建技能的标签",
    promptGuidelines: [
      "只对 custom-* 自建技能有效；对系统技能调用会报错，别拿它去改库里的技能。",
      "每一维是整体替换：要在原有基础上加一个，得把原有的连同新的一起传全（先用 list_capabilities 或 read 看现值）。",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "自建技能名（custom-<slug>）。" }),
      category: Type.Optional(Type.Array(Type.String(), { description: "适用品类，如 [\"女装\",\"连衣裙\"]。" })),
      genre: Type.Optional(Type.Array(Type.String(), { description: "内容体裁，如 [\"变装\",\"开箱\"]。" })),
      angle: Type.Optional(Type.Array(Type.String(), { description: "卖点角度，如 [\"性价比\",\"显瘦\"]。" })),
      av: Type.Optional(Type.Array(Type.String(), { description: "视听语言，如 [\"卡点BGM\",\"固定机位\"]。" })),
    }),

    async execute(_toolCallId, params) {
      const tenantId = config.getTenantId();
      const name = (params.name ?? "").trim();
      if (!isCustomSkill(name)) {
        throw new Error(`只有自建技能（custom-* 开头）能在这里改标签，收到：${name}。系统技能的标签需管理员改。`);
      }
      // ⚠️ setTenantSkillTags 是**整体替换**（writeTagsInto 对没给的维度写空数组，不是保持原值），
      // 所以这里先读现值再只覆盖显式给了的维度——否则"只改 category"会把另外三维清空。
      const cur = readTags(name, tenantId);
      const merged: Record<string, string[]> = {};
      let touched = 0;
      for (const d of TAG_DIMS) {
        const v = params[d as keyof typeof params] as string[] | undefined;
        if (v === undefined) {
          merged[d] = cur[d];
        } else {
          merged[d] = v;
          touched++;
        }
      }
      if (!touched) throw new Error(`至少给一维标签（${TAG_DIMS.join(" / ")}）。`);
      const next = setTenantSkillTags(tenantId ?? "default", name, merged);
      return {
        content: [
          {
            type: "text",
            text:
              `已更新「${name}」的标签：\n` +
              TAG_DIMS.map((d) => `- ${d}：${next[d].length ? next[d].join("、") : "（空）"}`).join("\n"),
          },
        ],
        details: { name },
      };
    },
  });
}
