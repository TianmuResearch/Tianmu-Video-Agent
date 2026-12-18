import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export interface RuntimeCtxConfig {
  getTenantId: () => string | undefined;
  getSessionId: () => string;
  getAgentId: () => string | undefined;
  getVideoBackend: () => string | undefined;
}

export function createRuntimeContextTool(config: RuntimeCtxConfig) {
  return defineTool({
    name: "get_runtime_context",
    label: "运行时上下文",
    description:
      "取当前运行时的权威信息。回答「今天/昨天/最近/本周/今年」这类相对时间问题前**必须**先用 key='time'，" +
      "不要凭记忆推算。key='operator'/'userId' 取当前操作人（本地工作区）。" +
      "省略 key 则返回会话业务上下文。不要用它索取密钥或身份凭据。",
    promptSnippet: "get_runtime_context: 取权威时间/操作人（问「今天」之前先调它）",
    promptGuidelines: ["涉及相对时间（今天、最近、本月）先调 key='time'，别用记忆里的日期。"],
    parameters: Type.Object({
      key: Type.Optional(
        Type.String({ description: "time / operator / userId。省略 = 返回业务上下文。" }),
      ),
    }),

    async execute(_id, params) {
      const tenant = config.getTenantId() ?? "default";
      const key = (params.key ?? "").trim();
      let text: string;
      if (!key) {
        text = JSON.stringify(
          {
            tenantId: tenant,
            sessionId: config.getSessionId(),
            agentId: config.getAgentId(),
            videoBackend: config.getVideoBackend(),
          },
          null,
          2,
        );
      } else if (key === "time") {
        const now = new Date();
        const p = (n: number) => String(n).padStart(2, "0");
        const mo = now.getMonth() + 1;
        text = JSON.stringify(
          {
            iso: now.toISOString(),
            date: `${now.getFullYear()}-${p(mo)}-${p(now.getDate())}`,
            time: `${p(now.getHours())}:${p(now.getMinutes())}:${p(now.getSeconds())}`,
            weekday: ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][now.getDay()],
            season: mo === 12 || mo <= 2 ? "冬季" : mo <= 5 ? "春季" : mo <= 8 ? "夏季" : "秋季",
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          },
          null,
          2,
        );
      } else if (key === "operator" || key === "userId") {
        text = JSON.stringify({ [key]: tenant, note: "本地工作区标识" }, null, 2);
      } else {
        throw new Error(`不认识的 key：${key}（可选 time / operator / userId，或省略）`);
      }
      return { content: [{ type: "text", text }], details: {} };
    },
  });
}
