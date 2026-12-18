/**
 * web_search —— 联网搜索（Tavily）。
 * POST https://api.tavily.com/search，返回摘要 + 结果列表（标题/URL/摘要），供 agent 参考并引用。
 */
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { ModelAPIError, env, postJson } from "../providers/http.js";

export function createWebSearchTool() {
  return defineTool({
    name: "web_search",
    label: "联网搜索",
    description:
      "联网搜索（Tavily），获取实时/外部信息：资料、事实、趋势、竞品、行情等。返回摘要与来源链接。" +
      "当需要最新信息或本地/工具无法提供的知识时使用；引用结论时带上来源。",
    promptSnippet: "web_search: 联网搜索实时信息（Tavily）",
    promptGuidelines: [
      "需要最新/外部信息（趋势、资料、事实核对）时用 web_search；引用时注明来源链接。",
    ],
    parameters: Type.Object({
      query: Type.String({ description: "搜索关键词或问题" }),
      max_results: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "返回结果数，默认 5" })),
    }),

    async execute(_toolCallId, params, signal) {
      const key = env("TAVILY_API_KEY");
      if (!key) throw new Error("联网搜索需要 TAVILY_API_KEY");
      // 时效性查询但没写年份 → 自动带上当前年份
      let query = params.query;
      if (
        /(最新|最近|今年|近期|热门|流行|latest|recent|trending|this year)/i.test(query) &&
        !/\b(19|20)\d{2}\b/.test(query)
      ) {
        query = `${new Date().getFullYear()} ${query}`;
      }
      const { status, json, text } = await postJson(
        "https://api.tavily.com/search",
        {
          api_key: key,
          query,
          max_results: params.max_results ?? 5,
          include_answer: true,
          search_depth: "basic",
        },
        { timeoutMs: 30000 },
      );
      if (status !== 200) {
        throw new ModelAPIError(`联网搜索失败 HTTP ${status}: ${text.slice(0, 200)}`, status, text);
      }
      const out: string[] = [];
      if (json?.answer) out.push(`摘要：${json.answer}`);
      const results: any[] = Array.isArray(json?.results) ? json.results : [];
      results.forEach((r, i) => {
        out.push(`${i + 1}. ${r.title ?? ""}\n${r.url ?? ""}\n${String(r.content ?? "").slice(0, 300)}`);
      });
      return {
        content: [{ type: "text", text: out.join("\n\n") || "未搜到相关结果。" }],
        details: {},
      };
    },
  });
}
