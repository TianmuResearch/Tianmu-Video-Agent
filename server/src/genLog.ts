/**
 * 生图/生视频生成日志（入参 + 结果），供后续模型优化建数据集。
 * 按租户隔离：写到该租户目录下 data/tenants/<id>/gen-log.jsonl（mediaDir 的上一级）。
 * data/ 已 gitignore，不入库。写失败静默，绝不影响生成主流程。
 *
 * 记录点在「工具」和「工作流节点」层——那里的引用还是原始短引用（$node / /media / prompt），
 * 不含 provider 层解析后的大 base64，所以直接记原始入参即可。
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface GenLogEntry {
  kind: "image" | "video";
  source: "tool" | "workflow";
  provider?: string;
  prompt?: string;
  /** 原始入参与引用（无 base64）：size/seed/ratio/duration/first_frame/audio/reference… */
  inputs?: Record<string, unknown>;
  result?: { fileName?: string; sourceUrl?: string };
  ms?: number;
  error?: string;
  /** 来自工作流时的节点 id */
  node?: string;
}

/**
 * 追加一条生成日志到该租户目录。
 * @param mediaDir 该租户的 media 目录（data/tenants/<id>/media）；日志写它的上一级。
 */
export function logGeneration(mediaDir: string, e: GenLogEntry): void {
  try {
    const dir = dirname(resolve(mediaDir)); // data/tenants/<id>/media → data/tenants/<id>
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "gen-log.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ...e }) + "\n", "utf8");
  } catch {
    /* 记录失败不影响生成 */
  }
}
