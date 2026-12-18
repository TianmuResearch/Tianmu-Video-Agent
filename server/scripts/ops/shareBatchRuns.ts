/**
 * 把批跑出来的会话做成**分享链接**，方便直接在网页里翻多轮轨迹。
 *
 * ```bash
 * npx tsx server/scripts/ops/shareBatchRuns.ts distill-k3
 * npx tsx server/scripts/ops/shareBatchRuns.ts distill-k3 kw-search-08 kw-logi-03   # 只挑几条
 * ```
 *
 * 为什么要这个：批跑的会话躺在 `data/tenants/<租户>/sessions/`，网页里看不到——
 * 分享是现成的只读视图（工具调用、卡片、多轮都按前端的样子渲染），
 * 比自己再拼一个页面靠谱，也不用把轨迹塞进报告里。
 *
 * 产出落在 `data/shares/`（本机运行产物）。真觉得某条值得留给别人，
 * 再用 `npm -w server run share:keep -- <token>` 提到 `.pi/shares/` 入库——
 * 别一次全提，那正是「轨迹不进 git」要挡的事。
 */
import { readdirSync } from "node:fs";
import { readTurns } from "../../src/eventLog.js";
import { createShare } from "../../src/share.js";
import { tenantPaths } from "../../src/paths.js";

const [tenant, ...only] = process.argv.slice(2);
if (!tenant) throw new Error("用法：shareBatchRuns.ts <租户> [case id …]");

const dir = tenantPaths(tenant).sessions;
const files = readdirSync(dir).filter((f) => f.endsWith(".events.jsonl"));
const pick = files.filter((f) => {
  // sessionId 是 `<批跑时间戳>-<case id>`，剥掉时间戳剩下的就是 case id。
  // 原来写死 `kw-[a-z]+-\d+`，换套命名（如 user-simulator 的 `sim-000`）就一条都挑不出来，
  // 而且**静默**挑不出来——只会说"0 条"，看不出是命名不匹配还是真没跑
  const id = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.events\.jsonl$/.exec(f)?.[1];
  return id && (only.length === 0 || only.includes(id));
});
if (!pick.length) throw new Error(`${dir} 里没有匹配的会话`);

const out: string[] = [];
for (const f of pick.sort()) {
  const caseId = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.events\.jsonl$/.exec(f)![1];
  const sessionId = f.replace(/\.events\.jsonl$/, "");
  const turns = readTurns(tenant, sessionId);
  if (!turns.length) {
    console.warn(`⚠️ ${caseId} 没读到轮次，跳过`);
    continue;
  }
  // 标题带上 case id 与轮数：分享列表里一眼能认出是哪条、跑了几轮
  const token = createShare({
    tenantId: tenant,
    sessionId,
    title: `${caseId}（${turns.length} 轮）`,
    agentLabel: tenant,
    turns,
  });
  out.push(`${caseId.padEnd(15)}${turns.length} 轮   #/s/${token}`);
}
console.log(out.join("\n"));
console.log(`\n共 ${out.length} 条。前端打开：<站点>/#/s/<token>`);
