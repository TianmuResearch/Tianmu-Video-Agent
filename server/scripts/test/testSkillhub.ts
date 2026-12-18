/**
 * 离线自检 SkillHub（不消耗额度、不需真实 LLM）：在临时租户上验证
 *   1. install 建出软链，且 pi 的 loadSkillsFromDir 能穿透软链读出该技能（本设计的核心假设）
 *   2. install 幂等；uninstall 后技能消失
 *   3. 安全：非法/不存在的技能名一律拒；uninstall 拒删租户自建真目录（不误删数据）
 *   4. 断链（库里技能被删）不炸：listInstalled 报 broken，loadSkillsFromDir 静默跳过
 *   5. ensureDefaultInstall 只初始化一次：卸载过的技能不会被下次建会话装回
 * 用法：npm -w server run test:skillhub
 */
import "../../src/env.js";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSkillsFromDir } from "@earendil-works/pi-coding-agent";
import { validateHub } from "../../src/skillhub.js";
import { tenantPaths } from "../../src/paths.js";
import { requestLanguage } from "../../src/language.js";
import { getScriptPreview, readScriptBody } from "../../src/scripts.js";
import {
  SKILLHUB_DIR,
  ensureDefaultInstall,
  installSkill,
  listHub,
  listInstalled,
  readSkillFiles,
  readTags,
  setHubSkillTags,
  setTenantSkillTags,
  uninstallSkill,
} from "../../src/skillhub.js";

let pass = 0;
let fail = 0;
function ok(name: string) { pass++; console.log(`  ✓ ${name}`); }
function bad(name: string, msg: string) { fail++; console.log(`  ✗ ${name} — ${msg}`); }
function expect(name: string, cond: boolean, msg = "断言失败") { cond ? ok(name) : bad(name, msg); }
function expectThrow(name: string, needle: string, fn: () => unknown) {
  try {
    fn();
    bad(name, "未抛错");
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (m.includes(needle)) ok(`${name}（${m.slice(0, 48)}…）`);
    else bad(name, `错误信息未含「${needle}」：${m}`);
  }
}

// 临时租户：名字带随机后缀，跑完删干净，不碰真实租户数据
const TENANT = `probe-skillhub-${Math.random().toString(36).slice(2, 8)}`;
const tp = tenantPaths(TENANT);

async function main() {
  const hub = listHub();
  console.log(`技能库 ${SKILLHUB_DIR}：${hub.length} 个技能 [${hub.map((s) => s.name).join(", ")}]`);
  if (!hub.length) {
    console.log("  ⚠ 技能库为空，无法自检");
    process.exit(1);
  }
  // 选一个「模型可见」的技能作 target：剧本库技能带 disable-model-invocation，
  // 装了也不进 <available_skills>，[7] 的可见性断言会挂——跳过它们。
  const isModelInvocable = (name: string) =>
    !/^\s*disable-model-invocation:\s*true/m.test(readSkillFiles(name)[0]?.content ?? "");
  const target = (hub.find((s) => isModelInvocable(s.name)) ?? hub[0]).name;

  console.log(`\n[1] install「${target}」→ 软链 + SDK 能穿透读出`);
  installSkill(TENANT, target);
  const link = join(tp.skills, target);
  expect("建出的是软链接（非拷贝）", lstatSync(link).isSymbolicLink(), "不是 symlink");
  const loaded = loadSkillsFromDir({ dir: tp.skills, source: "project" }).skills;
  expect(
    "loadSkillsFromDir 穿透软链读到技能",
    loaded.some((s) => s.name === target),
    `只读到 [${loaded.map((s) => s.name).join(", ")}]`,
  );
  expect("listInstalled 标为 linked", listInstalled(TENANT).find((s) => s.name === target)?.kind === "linked");

  console.log("\n[2] 幂等 / 卸载");
  installSkill(TENANT, target); // 再装一次不应抛错、不应变成嵌套目录
  expect("重复 install 幂等", lstatSync(link).isSymbolicLink() && listInstalled(TENANT).length === 1);
  uninstallSkill(TENANT, target);
  expect("卸载后链接消失", !existsSync(link) && listInstalled(TENANT).length === 0);
  uninstallSkill(TENANT, target); // 没装再卸不应抛错
  ok("重复 uninstall 幂等");

  console.log("\n[3] 安全边界");
  expectThrow("路径穿越名被拒", "非法", () => installSkill(TENANT, "../../../etc"));
  expectThrow("大写名被拒", "非法", () => installSkill(TENANT, "Video-Generation"));
  expectThrow("库里没有的技能被拒", "没有", () => installSkill(TENANT, "not-a-real-skill"));
  // 租户自建技能（真目录）不能被 hub 覆盖、也不能被 hub 卸载
  const customDir = join(tp.skills, "custom-probe");
  mkdirSync(customDir, { recursive: true });
  writeFileSync(join(customDir, "SKILL.md"), "---\nname: custom-probe\ndescription: 自检用\n---\n\n正文\n", "utf8");
  expectThrow("uninstall 拒删自建真目录", "自建", () => uninstallSkill(TENANT, "custom-probe"));
  expect("自建技能仍在", existsSync(join(customDir, "SKILL.md")));
  expect("listInstalled 标为 custom", listInstalled(TENANT).find((s) => s.name === "custom-probe")?.kind === "custom");

  console.log("\n[4] 断链不炸");
  const dangling = join(tp.skills, "gone-skill");
  installSkill(TENANT, target);
  unlinkSync(join(tp.skills, target)); // 软链要用 unlink 删（rmSync 会 EISDIR）
  symlinkSync("../../../../.pi/skillhub/gone-skill", dangling, "dir");
  const brokenEntry = listInstalled(TENANT).find((s) => s.name === "gone-skill");
  expect("断链被标为 broken", brokenEntry?.kind === "broken", `实际 ${brokenEntry?.kind}`);
  const afterBroken = loadSkillsFromDir({ dir: tp.skills, source: "project" }).skills;
  expect("断链下 loadSkillsFromDir 不抛错", Array.isArray(afterBroken));
  unlinkSync(dangling);

  console.log("\n[5] ensureDefaultInstall 只初始化一次");
  ensureDefaultInstall(TENANT);
  const afterInit = listInstalled(TENANT).filter((s) => s.kind === "linked").length;
  expect("默认集已装上", afterInit === hub.length, `装了 ${afterInit}，库里 ${hub.length}`);
  expect("标记文件已写", existsSync(join(tp.base, ".skillhub-init")));
  uninstallSkill(TENANT, target);
  ensureDefaultInstall(TENANT); // 二次调用不应把卸载掉的装回来
  expect(
    "卸载是粘性的（不会被装回）",
    !listInstalled(TENANT).some((s) => s.name === target),
    `${target} 又出现了`,
  );

  console.log("\n[6] readSkillFiles：技能不止 SKILL.md");
  requestLanguage.run("en", () => {
    const installed = listInstalled(TENANT);
    expect("英文界面按原文显示技能描述", listHub().every(skill =>
      skill.description === hub.find(original => original.name === skill.name)?.description));
    expect("已安装技能保留原文描述", installed.filter(skill => skill.kind === "linked").every(skill =>
      skill.description === hub.find(original => original.name === skill.name)?.description));
    expect("技能及参考文档预览与磁盘原文一致", hub.every(skill =>
      readSkillFiles(skill.name, TENANT).filter(file => file.path.endsWith(".md")).every(file =>
        file.content === readFileSync(join(SKILLHUB_DIR, skill.name, file.path), "utf8"))));
    const script = "custom-elevator-transition-workflow";
    const preview = getScriptPreview(script, TENANT);
    const original = requestLanguage.run("zh", () => getScriptPreview(script, TENANT));
    expect("英文剧本预览独立于中文执行指令", !!preview && !!original &&
      preview.body.includes("Elevator") && preview.body !== original.body &&
      readScriptBody(script, TENANT) === original.body);
  });
  {
    const one = readSkillFiles(target);
    expect("SKILL.md 排在最前", one[0]?.path === "SKILL.md", `第一个是 ${one[0]?.path}`);
    expect("SKILL.md 带正文", !!one[0]?.content?.length);
    // 找一个带**文本附属文件**的技能（如 decompose 的 tianmu-video-prompt-enhance.md）——
    // 注意技能目录可能还有示例 mp4 等二进制文件（列出但无 content），不能拿它断言"带内容"
    const withText = hub
      .map((h) => ({ name: h.name, files: readSkillFiles(h.name) }))
      .find((x) => x.files.slice(1).some((f) => f.path.endsWith(".md") && (f.content ?? "").length > 0));
    if (withText) {
      ok(`多文件技能 ${withText.name} 列出 ${withText.files.length} 个文件 [${withText.files.map((f) => f.path).join(", ")}]`);
      expect("文本附属文件带内容", withText.files.slice(1).some((f) => f.path.endsWith(".md") && (f.content ?? "").length > 0));
    } else {
      console.log("  ⚠ 库里没有带文本附属的多文件技能，跳过该断言");
    }
    expectThrow("非法技能名被拒", "非法", () => readSkillFiles("../../etc"));
    expectThrow("不存在的技能被拒", "找不到", () => readSkillFiles("definitely-not-a-skill"));
  }

  console.log("\n[7] 装/卸后 session.reload() 能热生效（回归：技能列表曾被闭包缓存住）");
  // 用占位 key 只做装配，不发真实请求
  if (!process.env.OPENROUTER_API_KEY && !process.env.ANTHROPIC_API_KEY) {
    process.env.ANTHROPIC_API_KEY = "sk-ant-placeholder-for-probe";
    process.env.AGENT_MODEL = process.env.AGENT_MODEL ?? "anthropic/claude-sonnet-5";
  }
  const { createAgentSessionFor } = await import("../../src/agent.js");
  const visibleSkills = (session: unknown): string[] => {
    const sp: string = (session as { systemPrompt?: string }).systemPrompt ?? "";
    const i = sp.lastIndexOf("<available_skills>");
    return i < 0 ? [] : [...sp.slice(i).matchAll(/<name>([^<]+)<\/name>/g)].map((m) => m[1]);
  };
  uninstallSkill(TENANT, target);
  const { session } = await createAgentSessionFor({ sessionId: "probe-reload", tenantId: TENANT });
  expect(`建会话时未装的技能不可见（${target}）`, !visibleSkills(session).includes(target));
  installSkill(TENANT, target);
  await session.reload();
  expect(
    "reload 后新装技能立刻可见",
    visibleSkills(session).includes(target),
    `可见 [${visibleSkills(session).join(", ")}]`,
  );
  uninstallSkill(TENANT, target);
  await session.reload();
  expect("reload 后被卸载技能立刻消失", !visibleSkills(session).includes(target));
  session.dispose?.();

  console.log("\n[8] 三维标签：存独立 meta 文件、不碰 SKILL.md、权限隔离");
  {
    // 租户自建技能（真目录），SKILL.md 只有 name/description/body
    const cname = "custom-tagtest";
    const cdir = join(tp.skills, cname);
    mkdirSync(cdir, { recursive: true });
    const body = "# 标题\n\n【商品】占位符正文\n- 步骤一\n- 步骤二";
    const skillMd = `---\nname: ${cname}\ndescription: 打标签测试技能\n---\n\n${body}\n`;
    writeFileSync(join(cdir, "SKILL.md"), skillMd, "utf8");

    // 自建 → 写租户 meta
    setTenantSkillTags(TENANT, cname, { category: ["服饰", "女装", "女装"], genre: ["穿搭展示"], angle: ["审美种草"], av: ["卡点硬切", "换装转场"] });
    const t = readTags(cname, TENANT);
    expect("category 写入并去重", JSON.stringify(t.category) === JSON.stringify(["服饰", "女装"]), JSON.stringify(t.category));
    expect("av 写入", t.av.includes("换装转场"));
    // 标签存 meta 文件、SKILL.md 一字未改
    expect("SKILL.md 未被碰（无 tags）", readFileSync(join(cdir, "SKILL.md"), "utf8") === skillMd);
    expect("租户 meta 文件已生成", existsSync(join(tp.base, "skills-meta.yaml")));
    // loader 仍能正常解析
    const reloaded = loadSkillsFromDir({ dir: tp.skills, source: "project" }).skills.find((s) => s.name === cname);
    expect("name/description 未坏", reloaded?.name === cname && !!reloaded?.description);
    // listInstalled 带出 tags
    const li = listInstalled(TENANT).find((s) => s.name === cname);
    expect("listInstalled 带 tags", !!li?.tags && li.tags.genre.includes("穿搭展示"));

    // 清空 → 该技能从 meta 删除（无 example 时）
    setTenantSkillTags(TENANT, cname, { category: [], genre: [], angle: [], av: [] });
    expect("清空后标签为空", readTags(cname, TENANT).category.length === 0);

    // 权限：租户不能改 hub（软链）技能，只有 admin 能
    const hubCustom = hub.map((s) => s.name).find((n) => n.startsWith("custom-"));
    if (hubCustom) {
      installSkill(TENANT, hubCustom); // 软链
      expectThrow("租户改系统技能标签被拒", "管理员", () => setTenantSkillTags(TENANT, hubCustom, { category: ["x"] }));
      // admin 写 hub meta 会动真实 .pi/skillhub/skills-meta.yaml → 备份后测、测完还原
      const hubMetaFile = join(SKILLHUB_DIR, "skills-meta.yaml");
      const backup = existsSync(hubMetaFile) ? readFileSync(hubMetaFile, "utf8") : null;
      try {
        setHubSkillTags(hubCustom, { category: ["admin改的"] });
        // 用别的租户读，确认 hub meta 生效（不受 TENANT 私有 meta 干扰）
        expect("admin 改 hub 技能标签生效", readTags(hubCustom, "some-other-probe-tenant").category.includes("admin改的"));
      } finally {
        if (backup != null) writeFileSync(hubMetaFile, backup, "utf8");
        else if (existsSync(hubMetaFile)) rmSync(hubMetaFile);
      }
    }
    expectThrow("非 custom 技能打标签被拒", "自建 custom", () =>
      setTenantSkillTags(TENANT, "video-generation", { category: ["x"] }),
    );
  }

  rmSync(tp.base, { recursive: true, force: true });
  // ───────── 技能库结构体检（frontmatter 坏了 pi 只留 diagnostics、技能安静消失）─────────
  {
    const problems = validateHub();
    const fatal = problems.filter((p) => p.fatal);
    expect("技能库无致命结构问题（frontmatter/name/重名）", fatal.length === 0,
      fatal.map((p) => `${p.skill}: ${p.why}`).join(" ｜ "));
    for (const p of problems.filter((x) => !x.fatal)) console.log(`  ⚠️ ${p.skill}: ${p.why}`);
  }

  console.log(`\n结果：${pass} 通过，${fail} 失败（临时租户已清理：${TENANT}）`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  rmSync(tp.base, { recursive: true, force: true });
  console.error(e);
  process.exit(1);
});
