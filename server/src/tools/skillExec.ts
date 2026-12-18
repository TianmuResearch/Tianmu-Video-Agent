import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { tenantPaths } from "../paths.js";
import { hubSkillPath } from "../skillhub.js";

/** 与 skillhub 的 SKILL_NAME 保持一致（同时挡目录穿越） */
const SKILL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 可执行的脚本后缀。其余要么用 read 看，要么根本不该跑 */
const RUNNABLE = new Set([".js", ".mjs", ".cjs", ".py", ".sh"]);
/** 明确不该 exec 的（平台文档专门强调过：这些用 read） */
const DOC_EXT = new Set([".md", ".json", ".yaml", ".yml", ".txt", ".csv", ".toml"]);

const TIMEOUT_DEFAULT = 30_000;
const TIMEOUT_MAX = 120_000;
const OUTPUT_DEFAULT = 32 * 1024;
const OUTPUT_MAX = 256 * 1024;

/**
 * 子进程能看到的环境变量。
 * 白名单而不是黑名单：新增一个密钥类 env 时，黑名单要记得加、白名单自动挡住。
 */
const ENV_PASS = ["PATH", "LANG", "LC_ALL", "TZ"];

function baseEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ENV_PASS) if (process.env[k]) out[k] = process.env[k]!;
  return out;
}

/** 技能目录：租户已装的优先（软链），回落中心库 */
function skillDir(skillId: string, tenantId?: string): string {
  if (!SKILL_ID.test(skillId)) throw new Error(`skill_id 非法：${skillId}`);
  // 库里可能分组存放（见 skillhub.hubSkillEntries），不能直接 join(SKILLHUB_DIR, id)
  const cands = [tenantId ? join(tenantPaths(tenantId).skills, skillId) : "", hubSkillPath(skillId) ?? ""].filter(Boolean);
  const hit = cands.find((p) => existsSync(join(p, "SKILL.md")) || existsSync(p));
  if (!hit) throw new Error(`找不到技能「${skillId}」——先用 list 确认技能 id 拼写`);
  return realpathSync(hit); // 软链落到真身，后面的包含判断才有意义
}

/** p 是否在 root 之内（两边都已 realpath）。同目录也算 */
function inside(root: string, p: string): boolean {
  return p === root || p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/** 解析并校验技能包内的相对路径；越界/不存在/不是文件都在这里挡掉 */
function resolveInSkill(root: string, rel: string, what: string): string {
  if (!rel || isAbsolute(rel)) throw new Error(`${what} 必须是技能包内的相对路径，收到：${rel || "(空)"}`);
  const raw = resolve(root, rel);
  if (!existsSync(raw)) throw new Error(`技能包里没有这个${what}：${rel}（先用 list 看清目录结构）`);
  // realpath 之后再判一次：这一步专门挡「路径本身合法、但它是一条指向包外的软链」
  const real = realpathSync(raw);
  if (!inside(root, real)) throw new Error(`${what} 越出技能包范围：${rel}`);
  return real;
}

function runtimeFor(file: string, want: string | undefined): { cmd: string; pre: string[] } {
  if (want && want !== "auto") {
    if (want === "direct") return { cmd: file, pre: [] };
    if (want === "node") return { cmd: "node", pre: [file] };
    if (want === "python") return { cmd: "python3", pre: [file] };
    if (want === "bash") return { cmd: "bash", pre: [file] };
    throw new Error(`不认识的 runtime：${want}`);
  }
  const ext = extname(file).toLowerCase();
  if (ext === ".py") return { cmd: "python3", pre: [file] };
  if (ext === ".sh") return { cmd: "bash", pre: [file] };
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return { cmd: "node", pre: [file] };
  return { cmd: file, pre: [] }; // 无后缀但有可执行位
}

export interface SkillExecCtx {
  getTenantId: () => string | undefined;
}

export function createSkillExecTool(config: SkillExecCtx) {
  return defineTool({
    name: "exec",
    label: "执行技能脚本",
    description:
      "执行技能包里**已有的**脚本文件（.js/.mjs/.cjs/.py/.sh）。仅当 SKILL.md 明确要求执行某个脚本时使用；" +
      "路径要从 SKILL.md、read 或 list 的输出里原样复制，不要自己拼。" +
      "**不是通用 shell**：不能拼 curl/wget、不能跑任意命令、不能执行 .md/.json/.yaml 这类文档（那些用 read）。" +
      "子进程只拿到受限环境变量，读不到服务端密钥。",
    promptSnippet: "exec: 跑技能包里已有的脚本（不是通用 shell）",
    promptGuidelines: [
      "只在 SKILL.md 明确写了「执行 scripts/xxx」时用它；路径原样复制，不确定就先 list。",
      "脚本失败时读 stderr 再决定下一步，不要把失败说成成功——退出码非 0 会如实返回。",
    ],
    parameters: Type.Object({
      skill_id: Type.String({ description: "技能 id，与技能目录名一致。" }),
      path: Type.String({ description: "技能包内的相对脚本路径，如 scripts/pay.py。必须是可执行脚本，不能是 .md/.json。" }),
      args: Type.Optional(Type.Array(Type.String(), { description: "命令行参数。" })),
      runtime: Type.Optional(Type.String({ description: "auto（默认，按后缀判断）/ direct / node / python / bash。" })),
      cwd: Type.Optional(Type.String({ description: "工作目录（技能包内的相对路径）。默认技能包根目录。" })),
      stdin: Type.Optional(Type.String({ description: "通过标准输入传给脚本的内容。" })),
      env: Type.Optional(Type.Record(Type.String(), Type.String(), { description: "额外环境变量。服务端密钥不会被透传。" })),
      timeout_ms: Type.Optional(Type.Integer({ description: `执行超时，默认 ${TIMEOUT_DEFAULT}，上限 ${TIMEOUT_MAX}。` })),
      output_limit: Type.Optional(Type.Integer({ description: `每个流保留的最大字节，默认 ${OUTPUT_DEFAULT}，上限 ${OUTPUT_MAX}。` })),
    }),

    async execute(_id, params, signal) {
      const root = skillDir(params.skill_id, config.getTenantId());
      const ext = extname(params.path).toLowerCase();
      if (DOC_EXT.has(ext)) {
        throw new Error(`${params.path} 是文档/数据文件，不能执行——用 read 查看它的内容。`);
      }
      const file = resolveInSkill(root, params.path, "脚本");
      if (!statSync(file).isFile()) throw new Error(`${params.path} 不是文件`);
      if (!RUNNABLE.has(ext)) {
        // 无后缀也允许，但必须真的有可执行位
        try {
          accessSync(file, constants.X_OK);
        } catch {
          throw new Error(`${params.path} 既不是 ${[...RUNNABLE].join("/")}，也没有可执行位`);
        }
      }
      const cwd = params.cwd ? resolveInSkill(root, params.cwd, "工作目录") : root;
      const timeout = Math.min(Math.max(1, params.timeout_ms ?? TIMEOUT_DEFAULT), TIMEOUT_MAX);
      const limit = Math.min(Math.max(1024, params.output_limit ?? OUTPUT_DEFAULT), OUTPUT_MAX);
      const { cmd, pre } = runtimeFor(file, params.runtime);

      const res = await new Promise<{ code: number | null; out: string; err: string; cut: boolean; timedOut: boolean }>(
        (done) => {
          const child = spawn(cmd, [...pre, ...(params.args ?? [])], {
            cwd,
            env: { ...baseEnv(), ...(params.env ?? {}) },
            stdio: ["pipe", "pipe", "pipe"],
          });
          let out = "", err = "", cut = false, timedOut = false;
          const grow = (cur: string, chunk: Buffer) => {
            if (cur.length >= limit) { cut = true; return cur; }
            const next = cur + chunk.toString("utf8");
            if (next.length > limit) { cut = true; return next.slice(0, limit); }
            return next;
          };
          child.stdout.on("data", (c) => { out = grow(out, c); });
          child.stderr.on("data", (c) => { err = grow(err, c); });
          const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeout);
          const onAbort = () => child.kill("SIGKILL");
          signal?.addEventListener("abort", onAbort);
          child.on("error", (e) => {
            clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
            done({ code: null, out, err: `${err}\n启动失败：${e.message}`, cut, timedOut });
          });
          child.on("close", (code) => {
            clearTimeout(timer); signal?.removeEventListener("abort", onAbort);
            done({ code, out, err, cut, timedOut });
          });
          if (params.stdin !== undefined) child.stdin.write(params.stdin);
          child.stdin.end();
        },
      );

      const head = res.timedOut
        ? `⏱ 超时（${timeout}ms）被终止`
        : `退出码 ${res.code ?? "(未正常退出)"}${res.code === 0 ? "" : " —— 未成功，请读下面的 stderr 判断原因，不要当成功处理"}`;
      const text = [
        head,
        res.out ? `\n--- stdout ---\n${res.out}` : "\n--- stdout --- (空)",
        res.err ? `\n--- stderr ---\n${res.err}` : "",
        res.cut ? `\n（输出超过 ${limit} 字节已截断）` : "",
      ].join("");
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
