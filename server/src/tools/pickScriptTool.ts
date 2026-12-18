import { localize, inEnglish } from "../language.js";
/**
 * pick_script —— 用户没指定剧本时，由模型从候选里挑一条，并把该剧本**全文**取回来照着执行。
 *
 * 为什么做成工具而不是服务端静默选好：
 * - 「智能匹配」是模型的判断（看得懂商品图、卖点、用户话术），规则只能做预筛；
 * - 工具调用天然产生一次 SSE，前端据此渲染「已匹配剧本」回执卡，让匹配结果**可见、可推翻**——
 *   静默匹配的话，商家永远不知道视频是按什么逻辑拍的，出了问题也无从调整；
 * - 剧本全文只在命中后进入上下文，不用把整个库的描述常驻 system prompt。
 *
 * 用户已显式指定剧本时不会走这里：index.ts 直接注入全文，模型无需再选（也不该改选）。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { getScript, readScriptBody, recordScriptMiss, recordScriptUse } from "../scripts.js";
import type { AssetDetails } from "./assetDetails.js";

/** 两个分支返回同一形状，显式标注避免 TS 从第一个 return 推窄 */
type PickDetails = { script: NonNullable<AssetDetails["script"]> };

export interface PickScriptConfig {
  getTenantId: () => string | undefined;
  /** 命中后记进会话，供后续轮次与前端展示 */
  onPicked?: (info: { name: string; title: string }) => void;
}

export function createPickScriptTool(config: PickScriptConfig) {
  return defineTool({
    name: "pick_script",
    label: "匹配剧本",
    description:
      "从剧本库里选定一条最适合当前商品的创作剧本，并取回它的完整分镜范式。" +
      "当用户要做带货视频、但没有指定用哪条剧本时，**在设计 prompt 之前先调用它**；" +
      "系统会在消息里给出候选清单，从中选最贴合商品类目与卖点的一条。" +
      "返回的剧本正文是本次创作的执行依据（分镜时间轴/运镜/口播/首帧策略/品类红线），必须照着执行。" +
      "用户已指定剧本时不要调用。",
    promptSnippet: "pick_script: 匹配并载入类目剧本",
    promptGuidelines: [
      "只在用户未指定剧本、且本次要做带货视频时调用，且只调一次；用户明确说了用哪条剧本就不要调。",
      "name 必须取自系统给出的候选清单；候选都不贴切时传 name=\"\"，会回落通用范式并记一笔类目缺口。",
      "reason 要写清判断依据（商品类目 + 卖点/话术线索），它会原样展示给用户。",
    ],
    parameters: Type.Object({
      name: Type.String({
        description:
          "选中剧本的 id（候选清单里的第一列，如 daihuo-women-apparel）。" +
          "候选都不贴切时传空字符串，表示没有合适剧本。",
      }),
      reason: Type.String({
        description: "选它的依据，一句话，会原样展示给用户。如「商品是连衣裙，卖点主打显瘦，命中女装剧本」。",
      }),
      categoryHint: Type.Optional(
        Type.String({
          description: "你判断出的商品类目（如「男鞋」「智能手表」）。没有合适剧本时用它记录类目缺口。",
        }),
      ),
    }),

    async execute(_toolCallId, params) {
      const tenantId = config.getTenantId();
      const name = params.name.trim();
      const reason = params.reason.trim();

      // 没有合适剧本：记一笔缺口，回落通用范式（不是失败，是诚实的降级）
      if (!name) {
        const hint = (params.categoryHint ?? "").trim();
        recordScriptMiss(hint || "未知类目");
        const details: PickDetails = {
          script: {
            name: "",
            title: "",
            matched: false,
            reason: reason || localize("No candidate fits this product", "候选剧本都不贴切"),
            categoryHint: hint,
            confidence: "low",
          },
        };
        return {
          content: [
            {
              type: "text" as const,
              text: inEnglish() ? `No library script fits ${hint || "this category"}. Use the general video-generation workflow and tell the user how the script was selected.` :
                `剧本库里暂时没有贴合${hint ? `「${hint}」` : "该类目"}的专属剧本。` +
                `请按 video-generation 技能的通用带货范式设计，并在给用户的开场里说明这一点。`,
            },
          ],
          details,
        };
      }

      const meta = getScript(name, tenantId);
      const body = readScriptBody(name, tenantId);
      if (!meta || !body) {
        // 不抛错：让模型知道选错了名字并从候选里重选，比中断这一轮好
        throw new Error(`剧本库里没有「${name}」。请从系统给出的候选清单里按 id 原样选择，或传空字符串回落通用范式。`);
      }

      recordScriptUse(tenantId ?? "default", name);
      config.onPicked?.({ name: meta.name, title: meta.title });

      const details: PickDetails = {
        script: {
          name: meta.name,
          title: meta.title,
          matched: true,
          reason,
          category: meta.category,
          duration: meta.duration,
          beats: meta.beats,
          confidence: "medium",
        },
      };
      return {
        content: [
          {
            type: "text" as const,
            text: inEnglish() ? `Loaded ${meta.title} (${meta.name}). Follow this script and replace its placeholders with the actual product details. Skip the category fallback.\n\n${body}` :
              `已载入剧本「${meta.title}」（${meta.name}）。以下是它的完整范式，本次创作严格照此执行：\n\n` +
              `${body}\n\n` +
              `[执行要求] 分镜时间轴、运镜、口播语气、首帧策略、品类红线全部以上文为准；` +
              `商品相关的占位符用本次商品的实际信息替换。` +
              `\n[跳过] 已有剧本，**不要再读 .pi/references/category/ 下的类目策略文件**` +
              `（那是没有剧本时的兜底，两份指导重叠且可能冲突）。`,
          },
        ],
        details,
      };
    },
  });
}
