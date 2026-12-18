/**
 * download_media —— 把 http/https 图片/视频链接下载到本地 media。
 * 环境里 read 只能读本地文件、抓不了网络链接；当 agent 拿到的是网络 URL
 * （如选品得到的商品主图链接）而不是对话上传的图时，先用本工具下载成本地
 * /media 地址，再作 generate_image 的 reference_image / generate_video 的 first_frame，
 * 或用 read 查看。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { downloadToMedia } from "../media.js";

export function createDownloadMediaTool(config: {
  mediaUrlPrefix?: string;
  mediaDir?: string; // 落盘目录（租户 media）
  readPathPrefix?: string; // 告知 agent 的本地读取路径前缀（如 data/tenants/<t>/media）
}) {
  const prefix = config.mediaUrlPrefix ?? "/media";
  const readPrefix = config.readPathPrefix ?? "media";
  return defineTool({
    name: "download_media",
    label: "下载素材",
    description:
      "把一个 http/https 的图片或视频直链下载到本地 media，返回可被本项目使用的 /media 本地地址。" +
      "当你手上是网络 URL（如选品得到的商品主图链接）而非对话上传的图时用它——" +
      "下载后的 /media 地址可**直接**作 generate_image 的 reference_image、generate_video 的 first_frame 传入（无需先 read）；若确要 read 查看，本地路径用 media/<文件名>（不是 /media/…）。",
    promptSnippet: "download_media: 下载网络图片/视频到本地 /media",
    promptGuidelines: [
      "拿到商品主图/参考图的网络链接、需要用它做图生图或视频首帧时，先 download_media 再把返回的 /media 地址传给生成工具。",
    ],
    parameters: Type.Object({
      url: Type.String({ description: "http/https 素材直链（图片或视频）" }),
    }),

    async execute(_toolCallId, params, signal) {
      const r = await downloadToMedia(params.url, { signal, mediaDir: config.mediaDir });
      const localUrl = `${prefix}/${r.fileName}`;
      const kb = (r.bytes / 1024).toFixed(0);
      return {
        content: [
          {
            type: "text",
            text: `已下载到本地：${localUrl}（${kb}KB${r.contentType ? `, ${r.contentType}` : ""}）。可直接作 reference_image / first_frame 传入；若要 read 查看，本地路径为 ${readPrefix}/${r.fileName}。`,
          },
        ],
        details: {},
      };
    },
  });
}
