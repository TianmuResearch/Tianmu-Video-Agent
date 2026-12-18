import { localize } from "../language.js";
/**
 * 供各 provider 复用的 HTTP 小工具（对应 Python 的 local_helper.py）。
 * 用 Node 全局 fetch，支持 GET/POST JSON、下载文件、深度查找字段、502 重试。
 */
import { randomUUID } from "node:crypto";
import { rename, rm, stat, writeFile } from "node:fs/promises";

export class ModelAPIError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
    readonly responseText?: string,
  ) {
    super(message);
    this.name = "ModelAPIError";
  }
}

export interface HttpResult {
  status: number;
  json: any;
  text: string;
}

/** 递归去掉对象里的 null/undefined */
export function dropNone<T>(value: T): T {
  if (Array.isArray(value)) return value.map((v) => dropNone(v)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== null && v !== undefined) out[k] = dropNone(v);
    }
    return out as T;
  }
  return value;
}

async function send(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<HttpResult> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let res: Response;
  try {
    res = await fetch(url, { ...init, signal: ac.signal });
  } catch (err) {
    clearTimeout(timer);
    throw new ModelAPIError(`请求失败: ${(err as Error).message}`);
  }
  clearTimeout(timer);
  const text = await res.text().catch(() => "");
  let json: any = {};
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw_text: text };
    }
  }
  return { status: res.status, json, text };
}

export async function postJson(
  url: string,
  body: unknown,
  opts: { headers?: Record<string, string>; timeoutMs?: number; dropNone?: boolean } = {},
): Promise<HttpResult> {
  const payload = opts.dropNone === false ? body : dropNone(body);
  return send(
    url,
    {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json", ...opts.headers },
      body: JSON.stringify(payload),
    },
    opts.timeoutMs ?? 300_000,
  );
}

export async function getJson(
  url: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number } = {},
): Promise<HttpResult> {
  return send(
    url,
    { method: "GET", headers: { Accept: "application/json", ...opts.headers } },
    opts.timeoutMs ?? 300_000,
  );
}

/**
 * 下载文件到本地。可带鉴权头（如 openrouter 的下载地址）。
 * - 网络抖动/中断会自动重试（retries 次），最常见的"生成成功但下载失败"多为瞬时网络问题，重试即可救回。
 * - 先下到 .part 临时文件、校验完整后原子 rename，绝不留半截坏文件（截断 mp4 会 moov atom not found）。
 * - 彻底失败时，错误里带上远端 URL —— 远端其实已生成，可据此用 download_media 找回，不静默丢失。
 */
export async function downloadToFile(
  url: string,
  filePath: string,
  opts: { headers?: Record<string, string>; timeoutMs?: number; minBytes?: number; retries?: number } = {},
): Promise<void> {
  const retries = opts.retries ?? 3; // 共尝试 retries+1 次
  let lastErr: unknown;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 600_000);
    const tmp = `${filePath}.part-${randomUUID()}`;
    try {
      const res = await fetch(url, { headers: opts.headers, signal: ac.signal });
      if (!res.ok) throw new ModelAPIError(`下载失败 HTTP ${res.status}`, res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      const cl = Number(res.headers.get("content-length") ?? "");
      if (Number.isFinite(cl) && cl > 0 && buf.byteLength !== cl) {
        throw new ModelAPIError(`下载不完整：收到 ${buf.byteLength} / 预期 ${cl} 字节`);
      }
      const min = opts.minBytes ?? 1024; // 视频/图片正常都远大于 1KB
      if (buf.byteLength < min) throw new ModelAPIError(`下载内容过小（${buf.byteLength} 字节），疑似失败`);
      await writeFile(tmp, buf);
      const st = await stat(tmp);
      if (st.size !== buf.byteLength) throw new ModelAPIError("落盘校验失败：文件大小不一致");
      await rename(tmp, filePath);
      return; // ✅ 成功
    } catch (err) {
      lastErr = err;
      await rm(tmp, { force: true }).catch(() => {}); // 清残片
      // 4xx（除 429）不可重试；其余（网络/超时/5xx/429）退避后重试
      const status = err instanceof ModelAPIError ? err.statusCode : undefined;
      const retriable = !(status && status >= 400 && status < 500 && status !== 429);
      if (attempt < retries && retriable) {
        await sleep(800 * (attempt + 1)); // 线性退避 0.8/1.6/2.4s
        continue;
      }
      break;
    } finally {
      clearTimeout(timer);
    }
  }

  const base = lastErr instanceof Error ? lastErr.message : String(lastErr);
  // 远端已生成，把 URL 带出来便于找回（可 download_media 重下）
  throw new ModelAPIError(`下载失败（已重试${retries}次）：${base}。远端地址：${url}`);
}

/** 在任意嵌套结构里按 key 名（不区分大小写）广度优先找第一个值。 */
export function deepFind(value: unknown, names: string[]): unknown {
  const wanted = new Set(names.map((n) => n.toLowerCase()));
  const queue: unknown[] = [value];
  while (queue.length) {
    const cur = queue.shift();
    if (Array.isArray(cur)) {
      queue.push(...cur);
    } else if (cur && typeof cur === "object") {
      for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
        if (wanted.has(k.toLowerCase())) return v;
        queue.push(v);
      }
    }
  }
  return undefined;
}

/** 在嵌套结构里找一个可下载的视频 URL（优先 .mp4）。 */
export function findVideoUrl(value: unknown): string {
  const queue: unknown[] = [value];
  const urls: string[] = [];
  while (queue.length) {
    const cur = queue.shift();
    if (Array.isArray(cur)) {
      queue.push(...cur);
    } else if (cur && typeof cur === "object") {
      for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
        const key = k.toLowerCase();
        if (typeof v === "string" && (key.includes("url") || key.includes("video"))) {
          urls.push(v);
        } else {
          queue.push(v);
        }
      }
    }
  }
  const httpUrls = urls.filter((u) => /^https?:\/\//i.test(u));
  return httpUrls.find((u) => u.toLowerCase().includes(".mp4")) ?? httpUrls[0] ?? "";
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ModelAPIError(localize("Cancelled", "已取消")));
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new ModelAPIError(localize("Cancelled", "已取消")));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function env(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}
