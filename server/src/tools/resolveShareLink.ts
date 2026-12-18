/**
 * resolve_share_link —— 把抖音/小红书的分享文案解析成可下载的素材直链，并落到本地 media。
 *
 * 用途限定：取回**参考素材做内部拆解**（接 analyze_video 走「对标爆款复刻」那条流程），
 * 或取回自己发布的内容。不要拿它做面向外部的去水印分发服务——水印是署名标识，
 * 去掉后再分发属于侵权，抓这些接口本身也违反平台 ToS。
 *
 * ── 原理（三步）─────────────────────────────────────────────
 * ① 短链还原：分享文案里是 v.douyin.com / xhslink.com 这类短链，**不跟随重定向**发一个请求，
 *    从 302 的 Location 头里拿到真实 URL，解出内容 id。
 * ② 取媒体直链：**不调需要签名的私有接口**，改成抓平台自己的分享页 HTML，解析页面里内联的
 *    状态 JSON。这两家都把完整的媒体信息塞在页面里：
 *      抖音   → window._ROUTER_DATA
 *      小红书 → window.__INITIAL_STATE__
 *    选这条路是因为抖音的 API 接口要 a_bogus/X-Bogus/msToken 签名，签名逻辑是混淆过的 JS
 *    且平台在主动对抗、隔段时间就变；页面内联 JSON 相对稳定，也不需要维护签名。
 * ③ 下载：直链有 Referer 防盗链，请求时要带对应的 Referer。
 *
 * ── 会失效 ─────────────────────────────────────────────────
 * 页面结构和字段路径由平台单方面决定，改版就会断。下面每个字段路径都写了多个候选并逐个兜底，
 * 但仍然会有取不到的时候——取不到就明确报错，不要静默返回空。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { downloadToMedia } from "../media.js";

/** 移动端 UA：抖音分享页对桌面 UA 返回的是引导下载 App 的壳，没有内联数据 */
const UA_MOBILE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

export interface ResolvedMedia {
  platform: "douyin" | "xiaohongshu";
  title: string;
  author?: string;
  /** 视频直链；图文笔记时为空 */
  videoUrl?: string;
  /** 图文笔记的图片直链 */
  imageUrls: string[];
  /** 请求直链时必须带的 Referer（防盗链） */
  referer: string;
  pageUrl: string;
}

/** 从分享文案里抠出第一个 http(s) 链接——用户粘进来的通常是「xx复制此链接，打开抖音…」一整段 */
export function pickUrl(text: string): string | null {
  const m = text.match(/https?:\/\/[^\s，,、"'）)】\]]+/);
  return m ? m[0] : null;
}

/** 跟随重定向直到拿到最终 URL。手动跟是为了拿中间的 Location（短链服务不返回 body） */
async function followRedirects(url: string, signal?: AbortSignal, max = 5): Promise<string> {
  let cur = url;
  for (let i = 0; i < max; i++) {
    const r = await fetch(cur, {
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": UA_MOBILE },
      signal,
    });
    const loc = r.headers.get("location");
    if (!loc) return cur;
    cur = new URL(loc, cur).toString();
  }
  return cur;
}

async function getHtml(url: string, referer: string, signal?: AbortSignal): Promise<string> {
  const r = await fetch(url, {
    headers: { "User-Agent": UA_MOBILE, Referer: referer, "Accept-Language": "zh-CN,zh;q=0.9" },
    signal,
  });
  if (!r.ok) throw new Error(`抓页面失败：HTTP ${r.status} ${url}`);
  return await r.text();
}

/**
 * 从 HTML 里抠出 `window.XXX = {...}` 的那段 JSON。
 * 不能用正则贪婪匹配到行尾——JSON 里有嵌套花括号和转义引号，得做花括号配对扫描。
 */
function extractInlineJson(html: string, varName: string): unknown | null {
  const key = html.indexOf(varName);
  if (key < 0) return null;
  const open = html.indexOf("{", key);
  if (open < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = open; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      let raw = html.slice(open, i + 1);
      // 小红书的内联状态里有裸 `undefined`，JSON.parse 会直接抛
      raw = raw.replace(/:\s*undefined\b/g, ":null");
      try {
        return JSON.parse(raw);
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** 在任意嵌套对象里按路径候选逐个试，取第一个非空值 */
function pick(obj: unknown, paths: string[][]): unknown {
  for (const p of paths) {
    let cur: unknown = obj;
    let ok = true;
    for (const k of p) {
      if (cur && typeof cur === "object" && k in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[k];
      } else {
        ok = false;
        break;
      }
    }
    if (ok && cur != null && cur !== "") return cur;
  }
  return undefined;
}

/** 深度优先找第一个满足条件的节点——页面结构改版时按 key 名兜底比写死路径耐用 */
function findDeep(obj: unknown, pred: (k: string, v: unknown) => boolean, depth = 0): unknown {
  if (depth > 12 || !obj || typeof obj !== "object") return undefined;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (pred(k, v)) return v;
    const hit = findDeep(v, pred, depth + 1);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

async function resolveDouyin(pageUrl: string, signal?: AbortSignal): Promise<ResolvedMedia> {
  const html = await getHtml(pageUrl, "https://www.douyin.com/", signal);
  const data = extractInlineJson(html, "window._ROUTER_DATA");
  if (!data) throw new Error("抖音页面里没找到 window._ROUTER_DATA——页面结构可能已改版");

  // loaderData 下的 key 带版本后缀（video_(id)/page、note_(id)/page…），按前缀找而不是写死
  const loader = pick(data, [["loaderData"]]) as Record<string, unknown> | undefined;
  let item: unknown;
  for (const [k, v] of Object.entries(loader ?? {})) {
    if (!/^(video|note)_/.test(k)) continue;
    item =
      pick(v, [
        ["videoInfoRes", "item_list", "0"],
        ["videoInfoRes", "aweme_detail"],
      ]) ?? item;
  }
  if (!item) item = findDeep(data, (k) => k === "aweme_detail" || k === "item_list");
  if (Array.isArray(item)) item = item[0];
  if (!item) throw new Error("抖音页面里没解析出作品信息");

  const title =
    (pick(item, [["desc"], ["title"]]) as string) || "抖音作品";
  const author = pick(item, [["author", "nickname"]]) as string | undefined;

  // play_addr 的 url_list 里是同一条视频的多个 CDN 地址；uri 有的带 playwm（烧了水印的转码）
  const urls = (pick(item, [
    ["video", "play_addr", "url_list"],
    ["video", "playApi"],
    ["video", "download_addr", "url_list"],
  ]) ?? []) as string[] | string;
  const list = Array.isArray(urls) ? urls : [urls];
  const videoUrl = list.filter(Boolean)[0];

  // 图文作品（images 非空）没有视频
  const imgs = (pick(item, [["images"]]) ?? []) as Array<Record<string, unknown>>;
  const imageUrls = Array.isArray(imgs)
    ? imgs
        .map((x) => (pick(x, [["url_list", "0"], ["urlList", "0"]]) as string) || "")
        .filter(Boolean)
    : [];

  if (!videoUrl && !imageUrls.length) throw new Error("抖音作品里既没取到视频也没取到图片直链");
  return { platform: "douyin", title, author, videoUrl, imageUrls, referer: "https://www.douyin.com/", pageUrl };
}

async function resolveXhs(pageUrl: string, signal?: AbortSignal): Promise<ResolvedMedia> {
  const html = await getHtml(pageUrl, "https://www.xiaohongshu.com/", signal);
  const data = extractInlineJson(html, "window.__INITIAL_STATE__");
  if (!data) throw new Error("小红书页面里没找到 window.__INITIAL_STATE__——可能需要登录 cookie，或页面已改版");

  // noteDetailMap 的 key 是 noteId，取第一个有 note 的
  const map = findDeep(data, (k) => k === "noteDetailMap") as Record<string, unknown> | undefined;
  let note: unknown;
  for (const v of Object.values(map ?? {})) {
    const n = pick(v, [["note"]]);
    if (n) {
      note = n;
      break;
    }
  }
  // noteDetailMap 路径没命中时，按 key 名兜底找一个像笔记的对象（改版时比写死路径耐用）
  if (!note) {
    note = findDeep(
      data,
      (k, v) =>
        k === "note" && !!v && typeof v === "object" && ("video" in (v as object) || "imageList" in (v as object)),
    );
  }
  if (!note) throw new Error("小红书页面里没解析出笔记内容");

  const title = (pick(note, [["title"], ["desc"]]) as string) || "小红书笔记";
  const author = pick(note, [["user", "nickname"]]) as string | undefined;

  // 视频：stream 下按编码分组（h264/h265/av1），每组是数组，取 masterUrl
  const stream = pick(note, [["video", "media", "stream"]]) as Record<string, unknown> | undefined;
  let videoUrl: string | undefined;
  for (const codec of ["h264", "h265", "av1"]) {
    const arr = stream?.[codec] as Array<Record<string, unknown>> | undefined;
    const u = arr?.[0] && (pick(arr[0], [["masterUrl"], ["backupUrls", "0"]]) as string);
    if (u) {
      videoUrl = u;
      break;
    }
  }

  const imgList = (pick(note, [["imageList"], ["imagesList"]]) ?? []) as Array<Record<string, unknown>>;
  const imageUrls = Array.isArray(imgList)
    ? imgList.map((x) => (pick(x, [["urlDefault"], ["url"], ["infoList", "0", "url"]]) as string) || "").filter(Boolean)
    : [];

  if (!videoUrl && !imageUrls.length) throw new Error("小红书笔记里既没取到视频也没取到图片直链");
  return { platform: "xiaohongshu", title, author, videoUrl, imageUrls, referer: "https://www.xiaohongshu.com/", pageUrl };
}

/** 解析分享文案 → 媒体直链。导出以便脚本直接用（不经 agent） */
export async function resolveShareLink(shareText: string, signal?: AbortSignal): Promise<ResolvedMedia> {
  const raw = pickUrl(shareText);
  if (!raw) throw new Error("分享文案里没找到 http(s) 链接");
  const pageUrl = await followRedirects(raw, signal);
  const host = new URL(pageUrl).hostname;
  if (/douyin\.com|iesdouyin\.com/.test(host)) return resolveDouyin(pageUrl, signal);
  if (/xiaohongshu\.com|xhslink\.com/.test(host)) return resolveXhs(pageUrl, signal);
  throw new Error(`暂不支持这个来源：${host}（当前支持抖音、小红书）`);
}

export function createResolveShareLinkTool(config: {
  mediaUrlPrefix?: string;
  mediaDir?: string;
  readPathPrefix?: string;
}) {
  const prefix = config.mediaUrlPrefix ?? "/media";
  const readPrefix = config.readPathPrefix ?? "media";
  return defineTool({
    name: "resolve_share_link",
    label: "解析分享链接",
    description:
      "把抖音/小红书的**分享文案或链接**解析成素材并下载到本地 media，返回 /media 地址与作品信息" +
      "（标题、作者、是视频还是图文）。用于取回**参考素材做拆解**——拿到 /media 地址后可接 " +
      "analyze_video 拆结构，或作 generate_image 的 reference_image。" +
      "仅在用户直接给出分享文案/链接时调用；只用于内部分析或用户自己的内容，不要用于对外分发。",
    promptSnippet: "resolve_share_link: 解析抖音/小红书分享链接并下载素材",
    promptGuidelines: [
      "用户粘了一段抖音/小红书分享文案想「拆解这个视频」「复刻这条」时，先 resolve_share_link 取回素材，再用 analyze_video 拆结构。",
    ],
    parameters: Type.Object({
      share_text: Type.String({
        description: "分享文案或链接原文，可以整段粘贴（含「复制此链接，打开抖音…」这类文字）",
      }),
      download: Type.Optional(
        Type.Boolean({ description: "是否下载到本地 media，默认 true；false 只返回直链不落盘" }),
      ),
    }),

    async execute(_toolCallId, params, signal) {
      const r = await resolveShareLink(params.share_text, signal ?? undefined);
      const lines = [
        `平台：${r.platform === "douyin" ? "抖音" : "小红书"}`,
        `标题：${r.title}`,
        r.author ? `作者：${r.author}` : "",
        r.videoUrl ? "类型：视频" : `类型：图文（${r.imageUrls.length} 张）`,
      ].filter(Boolean);

      if (params.download === false) {
        lines.push(r.videoUrl ? `视频直链：${r.videoUrl}` : `图片直链：\n${r.imageUrls.join("\n")}`);
        lines.push(`⚠️ 这些直链有 Referer 防盗链，请求时需带 Referer: ${r.referer}`);
        return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
      }

      // 只下视频；图文下前 9 张（笔记最多 9 图）
      const targets = r.videoUrl ? [r.videoUrl] : r.imageUrls.slice(0, 9);
      const saved: string[] = [];
      for (const u of targets) {
        const d = await downloadToMedia(u, {
          signal: signal ?? undefined,
          mediaDir: config.mediaDir,
          // CDN 认 UA + Referer，缺一个就 403
          headers: { "User-Agent": UA_MOBILE, Referer: r.referer },
          // 播放地址形如 /playwm/?video_id=xxx，URL 里推断不出扩展名
          ext: r.videoUrl ? ".mp4" : ".jpg",
          // 默认 30MB/30s 是给商品图设的，短视频拿不下来
          maxBytes: 200 * 1024 * 1024,
          timeoutMs: 180_000,
        });
        saved.push(d.fileName);
      }
      lines.push(`已下载 ${saved.length} 个文件：`);
      for (const f of saved) lines.push(`  ${prefix}/${f}　（read 用 ${readPrefix}/${f}）`);
      if (r.videoUrl) lines.push("可直接接 analyze_video 做结构拆解。");
      return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
    },
  });
}
