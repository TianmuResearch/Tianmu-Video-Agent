/**
 * create_skill —— 把一套流程沉淀为一个可复用技能。
 * 只允许写「本租户技能目录」下的 custom-<slug>/SKILL.md（受控前缀，避免误改中心库技能/项目文件）。
 * 沉淀出来的技能是租户私有的，不进中心技能库（.pi/skillhub）。
 * 写完标记会话待重载：本轮结束后 index.ts 会热 reload，同一对话的下一条消息即可用新技能。
 *
 * 两种形态（`kind`）：
 * - `script`（**默认**，保持历史行为）：出片**剧本**。带整套剧本库 frontmatter
 *   （kind/title/summary/category/tags/keywords/duration/ratio/pipeline/tier）+
 *   `disable-model-invocation: true`——剧本由服务端命中或用户在剧本库选定时整篇注入，
 *   不走模型自动候选。由 distill-skill / distill-skill-workflow 调用。
 * - `plain`：**通用任务技能**（调研流程、审核清单、文案规范…）。只写 name + description，
 *   不带剧本元数据、**不**禁用模型调用——所以它会进 <available_skills> 供模型自动命中，
 *   且不会污染剧本库（scripts.ts 只认 kind:script）。由 skill-creator 调用。
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { stringify as yamlStringify } from "yaml";

export interface CreateSkillConfig {
  skillsDir: string; // 本租户技能目录绝对路径（data/tenants/<id>/skills）
  markReload: () => void; // 标记会话待热重载
}

/** 归一 slug：小写、仅字母数字与连字符；去掉可能重复的 custom- 前缀 */
function normalizeSlug(raw: string): string {
  let s = raw.trim().toLowerCase().replace(/^custom-/, "");
  s = s.replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return s;
}

export function createSkillTool(config: CreateSkillConfig) {
  return defineTool({
    name: "create_skill",
    label: "创建技能",
    description:
      "把一套跑通、用户确认过的流程沉淀成一个可复用技能，写入本租户技能目录的 custom-<slug>/SKILL.md。" +
      "两种形态：kind=script（默认）写「出片剧本」，带剧本库元数据、由命中/选定时整篇注入；" +
      "kind=plain 写「通用任务技能」（调研流程/审核清单/文案规范…），不进剧本库、可被模型自动命中。" +
      "仅在用户明确要“把经验做成技能/沉淀/下次复用”且已确认技能正文后调用。" +
      "创建后本轮结束会自动热重载，同一对话下一条消息即可用新技能。",
    promptSnippet: "create_skill: 沉淀可复用技能",
    promptGuidelines: [
      "务必先把技能正文(SKILL.md body)完整展示给用户并获确认，再调用 create_skill。",
      "name 用简短英文 slug（如 apparel-hook-replica）；body 要写成可复用流程、把可变项留占位符。",
      '写「通用任务技能」（非出片剧本）时必须传 kind="plain"：默认的 script 会把它写成剧本、带上 disable-model-invocation，导致模型永远不会自动命中它。传 plain 时剧本元数据一概不用填。',
      "kind=script 时同时填一份「剧本库元数据」（写进 frontmatter，供剧本库卡片展示与命中匹配）：title/summary/category/tags/keywords/duration/ratio/pipeline/tier，据本次拆解/对话自动推荐、随正文一起给用户确认。tier 按打法定：单次直出=advanced、工作流分步=budget。",
    ],
    parameters: Type.Object({
      name: Type.String({
        description: "技能英文 slug（kebab-case，如 apparel-hook-replica）。会自动加 custom- 前缀。",
      }),
      kind: Type.Optional(
        Type.String({
          description:
            '技能形态："script"（默认）= 出片剧本，带剧本库元数据、由命中/用户选定时注入；' +
            '"plain" = 通用任务技能，只写 name+description，不进剧本库、可被模型自动命中。' +
            "写非出片类技能一律传 plain。",
        }),
      ),
      description: Type.String({
        description: "技能 description（一句话说明适用场景，用于命中判断）。写清“什么时候用这个技能”。",
      }),
      body: Type.String({
        description:
          "SKILL.md 正文（frontmatter 之后的 Markdown）：可复用的流程/固定的结构骨架/默认参数，" +
          "把可变项留成占位符（如【商品】【卖点】），供下次换场景复用。",
      }),
      // ── 剧本库元数据（写进 frontmatter，与手写剧本如 custom-elevator-transition-lookbook-replica 同构）──
      // kind=script 时必填 title/summary（execute 里校验）；kind=plain 时整组忽略，故 schema 上是可选。
      title: Type.Optional(
        Type.String({
          description: "【仅 kind=script】剧本中文名（剧本库卡片标题），如「电梯变装卡点·一衣多穿」。",
        }),
      ),
      summary: Type.Optional(
        Type.String({
          description:
            "【仅 kind=script】一句话说明这条剧本怎么拍（剧本库卡片副标题），如「固定机位正对电梯门、门框天然画框，鼓点硬切遮挡转场瞬间换衣」。",
        }),
      ),
      category: Type.Optional(
        Type.Array(Type.String(), {
          description: '适用商品类目，一级在前二级在后，如 ["服饰内衣","女装"]。如：美妆个护/食品生鲜/家居家纺/数码3C/母婴亲子。',
        }),
      ),
      categoryIds: Type.Optional(
        Type.Array(Type.String(), {
          description: '类目 ID（可选，与 category 逐一对应），如 ["1000","1001"]。不确定就省略。',
        }),
      ),
      tags: Type.Optional(
        Type.Array(Type.String(), {
          description: '剧本标签（剧本库筛选/展示用），如 ["电梯变装","一衣多穿","无口播","卡点BGM","需模特"]。',
        }),
      ),
      keywords: Type.Optional(
        Type.Array(Type.String(), {
          description: '检索关键词（命中匹配用，比 tags 更宽，含同义词/口语说法），如 ["电梯","变装","换装","一衣多穿","卡点","遮挡转场"]。',
        }),
      ),
      duration: Type.Optional(Type.Number({ description: "成片时长（秒），默认 15。" })),
      ratio: Type.Optional(Type.String({ description: "画幅，默认 9:16。" })),
      pipeline: Type.Optional(
        Type.String({ description: "生成管线：image-to-video（默认，图生视频）或 html-motion（HTML 动效）。" }),
      ),
      tier: Type.Optional(
        Type.String({
          description:
            "适配后端档位：advanced（强后端 happyhorse/seedance/vidu 单次直出）或 budget（弱后端 tianmu-video 工作流分步）。" +
            "由 distill-skill 沉淀=advanced，由 distill-skill-workflow 沉淀=budget。",
        }),
      ),
    }),

    async execute(_toolCallId, params) {
      const slug = normalizeSlug(params.name);
      if (!slug) throw new Error("技能名无效：请用字母/数字/连字符的英文 slug。");
      const skillName = `custom-${slug}`;
      const desc = params.description.trim().replace(/\r?\n/g, " ");
      if (!desc) throw new Error("技能 description 不能为空。");
      const body = params.body.trim();
      if (!body) throw new Error("技能正文(body)不能为空。");

      const dir = join(config.skillsDir, skillName);
      const file = join(dir, "SKILL.md");
      const existed = existsSync(file);

      // 形态：默认 script（历史行为不变）；plain = 通用任务技能。
      const plain = (params.kind ?? "").trim().toLowerCase() === "plain";

      const clean = (a?: string[]) => [...new Set((a ?? []).map((s) => String(s).trim()).filter(Boolean))];
      let frontmatter: Record<string, unknown>;
      if (plain) {
        // 通用技能：只有 pi 认的 name + description。
        // 刻意**不写** disable-model-invocation——通用技能就是要进 <available_skills> 让模型自动命中；
        // 也刻意不写 kind，scripts.ts 只认 kind:script，没这个字段自然不会进剧本库。
        frontmatter = { name: skillName, description: desc };
      } else {
        // 出片剧本：组装剧本库 frontmatter（与手写剧本同构，scripts.ts 直接识别为 kind:script 剧本）。
        // title/summary 在 schema 上是可选（plain 用不到），故这里替 script 补上必填校验。
        const title = (params.title ?? "").trim();
        const summary = (params.summary ?? "").trim();
        if (!title || !summary) {
          throw new Error(
            "kind=script（出片剧本）必须提供 title 与 summary（剧本库卡片的标题与副标题）。" +
              '若你要写的是通用任务技能而非出片剧本，请改传 kind="plain"。',
          );
        }
        frontmatter = {
          name: skillName,
          description: desc,
          // 退出模型自动候选：剧本由服务端命中/用户选定时注入全文（与手写剧本一致）
          "disable-model-invocation": true,
          kind: "script",
          title,
          summary,
          category: clean(params.category),
          categoryIds: clean(params.categoryIds),
          tags: clean(params.tags),
          keywords: clean(params.keywords),
          duration: typeof params.duration === "number" ? params.duration : 15,
          ratio: (params.ratio ?? "").trim() || "9:16",
          pipeline: params.pipeline === "html-motion" ? "html-motion" : "image-to-video",
          tier: params.tier === "budget" ? "budget" : "advanced",
        };
      }
      const content = `---\n${yamlStringify(frontmatter).trimEnd()}\n---\n\n${body}\n`;
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, content, "utf8");

      config.markReload();
      return {
        content: [
          {
            type: "text",
            text:
              `${existed ? "已更新" : "已创建"}${plain ? "通用" : "剧本"}技能「${skillName}」（本租户私有）。` +
              `本轮对话结束后会自动热重载，你在同一对话里发下一条消息即可用「${skillName}」。` +
              (plain
                ? "它会出现在模型的可用技能清单里、按 description 自动命中。"
                : "它已进剧本库，可指定它换商品批量出片。"),
          },
        ],
        details: {},
      };
    },
  });
}
