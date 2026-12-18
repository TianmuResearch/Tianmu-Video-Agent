/**
 * 离线自检工作流引擎（不消耗额度、不需真实 LLM/视频后端）：
 *   1. validateWorkflow 的错误分支：成环 / 悬空引用 / 缺 result / 缺必填字段 → 均应抛错含节点 id
 *   2. executeWorkflow 真跑：concat 两段样例视频 → assemble（shots 引用 $concat + /media 口播）
 *      覆盖 拓扑序、$node 与 /media 引用解析、real ffmpeg concat/assemble、最终 probeDuration>0
 *   2b. 局部重生（reuse）：pin 住上轮 concat 产物重跑同一条 spec → 该节点跳过、只重跑下游；
 *      并覆盖 reuse 的两个错误分支（节点不在 spec 里 / 产物文件已不在）
 *   3. 安全：/media/../../.env 与 http://169.254.169.254 引用应被挡下
 * 用法：npm -w server exec tsx scripts/testWorkflow.ts
 */
import "../../src/env.js";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { runCmd, probeDuration } from "../../src/media.js";
import { executeWorkflow, validateWorkflow, type WorkflowSpec } from "../../src/workflow/engine.js";

const REPO_ROOT = join(import.meta.dirname, "..", "..");
const MEDIA = join(REPO_ROOT, "media");

let pass = 0;
let fail = 0;
function ok(name: string) { pass++; console.log(`  ✓ ${name}`); }
function bad(name: string, msg: string) { fail++; console.log(`  ✗ ${name} — ${msg}`); }

/** 断言 fn 抛错且错误信息含 needle */
async function expectThrow(name: string, needle: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    bad(name, "未抛错");
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (m.includes(needle)) ok(`${name}（${m.slice(0, 60)}…）`);
    else bad(name, `错误信息未含「${needle}」：${m}`);
  }
}

async function main() {
  console.log("[1] validateWorkflow 错误分支");
  // 成环
  await expectThrow("成环", "成环", () =>
    validateWorkflow({
      nodes: [
        { id: "a", type: "concat", params: { videos: ["$b", "$b"] } },
        { id: "b", type: "concat", params: { videos: ["$a", "$a"] } },
      ],
      result: "$a",
    } as WorkflowSpec),
  );
  // 悬空引用
  await expectThrow("悬空引用", "不存在", () =>
    validateWorkflow({
      nodes: [{ id: "a", type: "concat", params: { videos: ["$ghost", "$ghost"] } }],
      result: "$a",
    } as WorkflowSpec),
  );
  // 缺 result
  await expectThrow("result 悬空", "result", () =>
    validateWorkflow({
      nodes: [{ id: "a", type: "assemble", params: { shots: [{ video: "/media/x.mp4" }] } }],
      result: "$nope",
    } as WorkflowSpec),
  );
  // 缺必填字段（gen_image 无 prompt）
  await expectThrow("缺必填字段", "缺 prompt", () =>
    validateWorkflow({
      nodes: [{ id: "img", type: "gen_image", params: {} }],
      result: "$img",
    } as WorkflowSpec),
  );
  // duration_from 非 $ 引用
  await expectThrow("duration_from 非引用", "duration_from", () =>
    validateWorkflow({
      nodes: [{ id: "v", type: "gen_video", params: { prompt: "x", duration_from: "3" } }],
      result: "$v",
    } as WorkflowSpec),
  );
  // 正例：拓扑序（assemble 依赖 concat）
  try {
    const order = validateWorkflow({
      nodes: [
        { id: "final", type: "assemble", params: { shots: [{ video: "$cat" }] } },
        { id: "cat", type: "concat", params: { videos: ["/media/a.mp4", "/media/b.mp4"] } },
      ],
      result: "$final",
    } as WorkflowSpec);
    if (order.indexOf("cat") < order.indexOf("final")) ok(`拓扑序正确 [${order.join(" → ")}]`);
    else bad("拓扑序", `顺序错误 [${order.join(" → ")}]`);
  } catch (e) {
    bad("拓扑序", e instanceof Error ? e.message : String(e));
  }

  console.log("\n[2] executeWorkflow 真跑（concat → assemble）");
  {
    const md = mkdtempSync(join(tmpdir(), "wf-test-"));
    const mp4s = ["warm.mp4", "cool.mp4"];
    const mp3 = "tone.mp3";
    for (const [index, file] of mp4s.entries()) {
      await runCmd("ffmpeg", ["-f", "lavfi", "-i", "color=c=" + ["tan", "teal"][index] + ":s=160x240:r=24",
        "-t", "1", "-pix_fmt", "yuv420p", join(md, file)], 30000);
    }
    await runCmd("ffmpeg", ["-f", "lavfi", "-i", "sine=frequency=330:duration=2", join(md, mp3)], 30000);
    const spec: WorkflowSpec = {
      version: 1,
      output: { width: 480, height: 854, fps: 24 },
      nodes: [
        { id: "cat", type: "concat", params: { videos: [`/media/${mp4s[0]}`, `/media/${mp4s[1]}`] } },
        { id: "final", type: "assemble", params: { shots: [{ video: "$cat", voice: `/media/${mp3}` }] } },
      ],
      result: "$final",
    } as WorkflowSpec;

    let skeleton = "";
    const doneSteps: string[] = [];
    const { fileName: outName, nodeOutputs } = await executeWorkflow(spec, {}, {
      mediaDir: md,
      onInit: (init) => { skeleton = init.nodes.map((n) => `${n.id}[${n.deps.join(",")}]`).join(" "); },
      onProgress: (p) => { if (p.status === "done") doneSteps.push(`${p.nodeType}(${p.completed}/${p.total})`); },
    });
    if (Object.keys(nodeOutputs).length) ok(`回传逐节点产物（${Object.keys(nodeOutputs).length} 个：${Object.keys(nodeOutputs).join(",")}）`);
    else bad("逐节点产物", "nodeOutputs 为空");
    if (skeleton.includes("final[cat]")) ok(`骨架含依赖 [${skeleton}]`);
    else bad("骨架", `onInit 未给出依赖：${skeleton}`);
    const outPath = join(md, outName);
    const dur = await probeDuration(outPath);
    if (existsSync(outPath) && dur > 0) ok(`产出成片 ${basename(outName)}（${dur.toFixed(1)}s，done: ${doneSteps.join(" → ")}）`);
    else bad("真跑", `无产物或时长为 0（${outPath}, dur=${dur}）`);
    console.log(`    输出目录：${md}`);

    console.log("\n[2b] 局部重生（reuse）：pin 住 cat，只重跑下游 final");
    const pinnedCat = nodeOutputs.cat;
    const ran: string[] = []; // 本轮真正开跑（emit running）的节点
    const reused: string[] = []; // 被 pin、直接标完成的节点
    const r2 = await executeWorkflow(spec, {}, {
      mediaDir: md,
      reuse: { cat: pinnedCat },
      onProgress: (p) => {
        if (p.status === "running") ran.push(p.nodeId);
        else if (p.status === "done" && p.message.includes("复用")) reused.push(p.nodeId);
      },
    });
    if (!ran.includes("cat") && ran.includes("final")) ok(`reuse：cat 跳过重跑、final 重跑（ran=[${ran.join(",")}]）`);
    else bad("reuse 跳过", `重跑集合不对：ran=[${ran.join(",")}]`);
    if (reused.includes("cat") && r2.nodeOutputs.cat === pinnedCat) ok(`reuse：cat 沿用上轮产物 ${pinnedCat}`);
    else bad("reuse 沿用", `cat 产物=${r2.nodeOutputs.cat}，期望 ${pinnedCat}`);
    if (r2.fileName !== outName && existsSync(join(md, r2.fileName))) ok(`reuse：下游重出成片 ${basename(r2.fileName)}`);
    else bad("reuse 成片", `未产出新成片（${r2.fileName}，上轮 ${outName}）`);
    await expectThrow("reuse 节点不在 spec 里", "不在本 workflow 里", () =>
      executeWorkflow(spec, {}, { mediaDir: md, reuse: { ghost: pinnedCat } }),
    );
    await expectThrow("reuse 产物已丢失", "取不到", () =>
      executeWorkflow(spec, {}, { mediaDir: md, reuse: { cat: "/media/not-there.mp4" } }),
    );
  }

  console.log("\n[3] 安全：越界/内网引用被挡");
  await expectThrow("路径穿越", "取不到", () =>
    executeWorkflow(
      { nodes: [{ id: "c", type: "concat", params: { videos: ["/media/../../.env", "/media/../../.env"] } }], result: "$c" } as WorkflowSpec,
      {},
      { mediaDir: MEDIA },
    ),
  );
  await expectThrow("SSRF 内网", "SSRF", () =>
    executeWorkflow(
      { nodes: [{ id: "c", type: "concat", params: { videos: ["http://169.254.169.254/latest/meta-data/", "http://169.254.169.254/"] } }], result: "$c" } as WorkflowSpec,
      {},
      { mediaDir: MEDIA },
    ),
  );

  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
