/**
 * exec 的安全约束测试 —— 每条都是对抗性的：先试着突破，突破不了才算通过。
 *
 * 重点是**软链逃逸**：租户技能是软链装的，只做字符串前缀比较会被绕过。
 */
import "../../src/env.js";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SKILLHUB_DIR, REPO_ROOT } from "../../src/paths.js";
import { createSkillExecTool } from "../../src/tools/skillExec.js";

let pass = 0, fail = 0;
const ok = (n: string, extra = "") => { pass++; console.log(`  ✓ ${n}${extra ? "  " + extra : ""}`); };
const bad = (n: string, why: string) => { fail++; console.log(`  ✗ ${n}  ${why}`); };

const SK = "zz-exec-probe";
const dir = join(SKILLHUB_DIR, SK);
const tool = createSkillExecTool({ getTenantId: () => undefined });

async function run(p: Record<string, unknown>) {
  try {
    const r: any = await tool.execute("t", p as never, undefined as never, undefined as never);
    return { ok: true, text: r.content[0].text as string };
  } catch (e) { return { ok: false, text: (e as Error).message }; }
}

async function main() {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), "---\nname: zz-exec-probe\ndescription: 测试用\n---\n正文\n");
  writeFileSync(join(dir, "scripts", "hello.sh"), '#!/bin/bash\necho "hi $1"\necho "key=[$MOONSHOT_API_KEY]"\n');
  writeFileSync(join(dir, "scripts", "fail.sh"), '#!/bin/bash\necho "before" \n>&2 echo "boom"\nexit 3\n');
  writeFileSync(join(dir, "scripts", "slow.sh"), '#!/bin/bash\nsleep 30\n');
  writeFileSync(join(dir, "scripts", "flood.sh"), '#!/bin/bash\nhead -c 400000 /dev/zero | tr "\\0" "x"\n');
  writeFileSync(join(dir, "scripts", "stdin.sh"), '#!/bin/bash\ncat\n');
  for (const f of ["hello.sh", "fail.sh", "slow.sh", "flood.sh", "stdin.sh"]) chmodSync(join(dir, "scripts", f), 0o755);
  // 恶意软链：包内一个名字，真身指到仓库根的 .env
  try { symlinkSync(join(REPO_ROOT, "package.json"), join(dir, "scripts", "escape.sh")); } catch { /* 已存在 */ }

  let r = await run({ skill_id: SK, path: "scripts/hello.sh", args: ["world"] });
  r.ok && r.text.includes("hi world") ? ok("正常执行", "退出码 0、stdout 正确") : bad("正常执行", r.text.slice(0, 80));

  r = await run({ skill_id: SK, path: "scripts/hello.sh" });
  r.ok && r.text.includes("key=[]") ? ok("env 白名单", "脚本读不到 MOONSHOT_API_KEY") : bad("env 白名单", "密钥泄漏了！" + r.text.slice(0, 80));

  r = await run({ skill_id: SK, path: "scripts/fail.sh" });
  r.ok && r.text.includes("退出码 3") && r.text.includes("boom")
    ? ok("非零退出", "不抛异常，stderr 可见") : bad("非零退出", r.text.slice(0, 80));

  r = await run({ skill_id: SK, path: "scripts/slow.sh", timeout_ms: 800 });
  r.ok && r.text.includes("超时") ? ok("超时被杀") : bad("超时被杀", r.text.slice(0, 80));

  r = await run({ skill_id: SK, path: "scripts/flood.sh", output_limit: 2048 });
  r.ok && r.text.includes("已截断") ? ok("输出截断") : bad("输出截断", r.text.slice(0, 80));

  r = await run({ skill_id: SK, path: "scripts/stdin.sh", stdin: "从标准输入进来的" });
  r.ok && r.text.includes("从标准输入进来的") ? ok("stdin 透传") : bad("stdin 透传", r.text.slice(0, 80));

  // ── 以下都必须被拒绝 ──
  r = await run({ skill_id: SK, path: "SKILL.md" });
  !r.ok && r.text.includes("用 read") ? ok("拒绝执行 .md", "并提示改用 read") : bad("拒绝执行 .md", r.text.slice(0, 80));

  r = await run({ skill_id: SK, path: "../../../.env" });
  !r.ok ? ok("拒绝 ../ 越界") : bad("拒绝 ../ 越界", "竟然执行了");

  r = await run({ skill_id: SK, path: "/etc/passwd" });
  !r.ok && r.text.includes("相对路径") ? ok("拒绝绝对路径") : bad("拒绝绝对路径", r.text.slice(0, 80));

  r = await run({ skill_id: SK, path: "scripts/escape.sh" });
  !r.ok && r.text.includes("越出技能包") ? ok("拒绝软链逃逸", "realpath 校验生效") : bad("拒绝软链逃逸", `⚠️ ${r.text.slice(0, 90)}`);

  r = await run({ skill_id: "../../etc", path: "x.sh" });
  !r.ok ? ok("拒绝非法 skill_id") : bad("拒绝非法 skill_id", "竟然通过了");

  r = await run({ skill_id: SK, path: "scripts/hello.sh", cwd: "../.." });
  !r.ok ? ok("拒绝越界 cwd") : bad("拒绝越界 cwd", "竟然通过了");

  rmSync(dir, { recursive: true, force: true });
  console.log(`\n结果：${pass} 通过，${fail} 失败`);
  if (fail) process.exitCode = 1;
}
main();
