import { localize, inEnglish } from "../language.js";
/**
 * execute_workflow —— 把一份声明式工作流 spec（DAG）在服务端一次跑完整条：
 * 生图 → 生视频 → TTS → 拼接/组装，逐节点发进度，最终返回成片。
 *
 * 供弱后端（ltx / tianmu-video）「工作流生成」用：先由 decompose_script_to_workflow 技能
 * 把已确认脚本翻译成 spec，再交本工具执行。强后端一次成片请直接用 generate_video。
 *
 * spec 结构与安全边界见 workflow/engine.ts（模型只给结构化 spec，碰不到路径/命令行）。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import type { AssetDetails } from "./assetDetails.js";
import { WorkflowSchema, executeWorkflow, type WorkflowSpec } from "../workflow/engine.js";

export function createExecuteWorkflowTool(config: {
  mediaDir: string;
  mediaUrlPrefix?: string;
  getBackend?: () => string | undefined;
  getProductImage?: () => string | undefined;
  getTenantId?: () => string | undefined;
}) {
  const prefix = config.mediaUrlPrefix ?? "/media";
  return defineTool({
    name: "execute_workflow",
    label: "编排出片",
    description:
      "把一份工作流 spec（DAG：gen_image/tts/gen_video/concat/assemble 节点）在服务端一次跑完整条并返回成片。" +
      "用于弱后端（ltx/tianmu-video）的「分步生成再拼接」：先用 decompose_script_to_workflow 技能把已确认脚本翻译成 spec，再交本工具执行。" +
      "引用语法：$节点id=该节点产物、@product=会话商品图、/media·https=字面地址。执行较久（逐节点生成），中途发进度。",
    promptSnippet: "execute_workflow: 按 DAG 一次跑完分步出片",
    promptGuidelines: [
      "先经 decompose_script_to_workflow 产出并让用户确认「怎么拆」，再构造 spec 调本工具。",
      "带口播：每拍 gen_image + tts + gen_video(first_frame=$img, duration_from=$tts, generate_audio=false)，末节点 assemble（shots 逐拍 {video:$vid, voice:$tts}，可选 bgm）。",
      "不带口播：每拍 gen_image + gen_video，末节点 concat（videos 按序）。",
      "一致性：多拍复用同一 $img 作 first_frame（或首帧用 @product）。result 指向末节点。",
      "局部重生：某拍/节点要改时，别整条重跑——重发同一份 spec，并用 reuse 把【未改动】节点 pin 到上一轮返回的 /media 产物；只有没进 reuse 的节点（改动节点及其下游）会重跑。",
    ],
    parameters: Type.Object({
      // 有的模型（如 kimi）会把嵌套对象整体字符串化，这里同时接受对象与 JSON 字符串，execute 里统一解析；
      // 真正的结构校验交给 executeWorkflow 内的 validateWorkflow（报错更具体）。
      workflow: Type.Union([WorkflowSchema, Type.String()], {
        description: "工作流 DAG。直接传 JSON 对象（推荐）；只能传字符串的环境可传该 DAG 的 JSON 字符串，服务端会自动解析。",
      }),
      reuse: Type.Optional(
        Type.Union([Type.Record(Type.String(), Type.String()), Type.String()], {
          description:
            "局部重生（可选）：把上一轮【未改动】的节点 pin 住、复用其产物，只重跑改动节点及其下游。" +
            '形如 {"img1":"/media/xxx.png","vid1":"/media/yyy.mp4"}，地址取自上一轮返回的[各节点产物]。' +
            "改动的节点及其所有下游节点【不要】列进来（列了会沿用旧产物、改不动）。省略=整条从头重生。",
        }),
      ),
    }),

    async execute(_toolCallId, params, signal, onUpdate) {
      const emit = (d: AssetDetails) =>
        onUpdate?.({ content: [{ type: "text", text: d.message ?? d.status }], details: d });

      // 容错：模型把 workflow 整体字符串化时，这里 JSON.parse 回对象
      let wf: WorkflowSpec;
      const raw = params.workflow as unknown;
      if (typeof raw === "string") {
        try {
          wf = JSON.parse(raw) as WorkflowSpec;
        } catch (e) {
          throw new Error(`workflow 传成了字符串但不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
        }
      } else {
        wf = raw as WorkflowSpec;
      }

      // reuse 同样容错：可传对象或 JSON 字符串
      let reuse: Record<string, string> | undefined;
      const rawReuse = (params as { reuse?: unknown }).reuse;
      if (typeof rawReuse === "string" && rawReuse.trim()) {
        try {
          reuse = JSON.parse(rawReuse) as Record<string, string>;
        } catch (e) {
          throw new Error(`reuse 传成了字符串但不是合法 JSON：${e instanceof Error ? e.message : String(e)}`);
        }
      } else if (rawReuse && typeof rawReuse === "object") {
        reuse = rawReuse as Record<string, string>;
      }

      emit({ kind: "video", status: "generating", message: reuse ? localize("Regenerating the affected workflow nodes…", "工作流局部重生中…") : localize("Starting the workflow…", "工作流开始执行…") });

      const { fileName, nodeOutputs } = await executeWorkflow(
        wf,
        {
          videoBackend: config.getBackend?.(),
          productImageDataUrl: config.getProductImage?.(),
          tenantId: config.getTenantId?.(),
        },
        {
          mediaDir: config.mediaDir,
          signal,
          reuse,
          onInit: (init) =>
            emit({ kind: "video", status: "generating", message: localize("Starting the workflow…", "工作流开始执行…"), wfInit: init }),
          onProgress: (p) =>
            emit({
              kind: "video",
              status: "generating",
              percent: Math.round((p.completed / p.total) * 100),
              message: `[${p.completed}/${p.total}] ${p.message}`,
              wfNode: {
                id: p.nodeId,
                type: p.nodeType,
                status: p.status,
                message: p.message,
                outputUrl: p.outputUrl,
                outputKind: p.outputKind,
              },
            }),
        },
      );

      const localUrl = `${prefix}/${fileName}`;
      const outputsList = Object.entries(nodeOutputs)
        .map(([id, url]) => `${id}=${url}`)
        .join("  ");
      return {
        content: [
          {
            type: "text",
            text: inEnglish()
              ? `Workflow video ready: ${localUrl}\nNode outputs: ${outputsList}\nTo revise, reuse unchanged outputs and rerun the edited nodes and their dependents.`
              : `工作流成片已生成：${localUrl}\n` +
              `[各节点产物] ${outputsList}\n` +
              `（只想改某个节点时，重发同一 spec 并把上面【未改动】的节点连同其地址放进 reuse 参数——` +
              `改动节点及其下游不要放进 reuse，只有它们会重跑。）`,
          },
        ],
        details: { kind: "video", status: "done", percent: 100, localUrl, message: localize("Workflow video ready", "工作流成片已生成") },
      };
    },
  });
}
