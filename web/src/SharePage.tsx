import { LanguageSelect } from "./components/LanguageSelect";
import { t as uiText, useLanguage } from "./locale";
/**
 * 公开只读的分享页（`#/s/<token>`）。
 *
 * 为什么独立成页而不是在 App 里 early return：App 的 hooks 在任何早退之前就已经跑了
 * ——`fetchMe()`/`fetchAgents()`（都要鉴权）以及 `listConvs()/newConv()`，后者会给
 * **每个陌生访客本地建一条垃圾会话**。所以分叉放在 main.tsx，App 根本不挂载。
 *
 * 轨迹重建复用 `reduceEvent`：实时流、断线重放、分享页三条路共用同一个 reducer，
 * 保证三边渲染零漂移。
 */
import { useEffect, useState } from "react";
import { fetchShare, type SharedConv } from "./api";
import { reduceEvent, sumUsage } from "./eventReducer";
import { putProducts } from "./productStore";
import { Message } from "./components/Message";
import type { ChatMessage, MsgPart } from "./types";

let uid = 0;
const nextId = () => `s${++uid}`;

/** turns → 与实时流完全同构的 ChatMessage[] */
function buildMessages(conv: SharedConv): ChatMessage[] {
  const msgs: ChatMessage[] = [];
  for (const t of conv.turns) {
    if (t.userText) msgs.push({ id: nextId(), role: "user", text: t.userText });
    const am: ChatMessage = { id: nextId(), role: "assistant", text: "", parts: [] };
    let parts: MsgPart[] = [];
    for (const ev of t.events) {
      // putProducts：轨迹里的 products 事件自己把商品明细灌进库，
      // 否则陌生访客没有 localStorage 快照，商品卡会全是「明细未加载」
      const out = reduceEvent(parts, ev, putProducts);
      parts = out.parts;
      if (out.msgError) am.error = out.msgError;
      if (out.turnMs != null) am.ms = out.turnMs;
      if (out.addUsage) am.usage = sumUsage(am.usage, out.addUsage);
    }
    am.parts = parts;
    msgs.push(am);
  }
  return msgs;
}

export function SharePage({ token }: { token: string }) {
  const locale = useLanguage();
  const [conv, setConv] = useState<SharedConv | null>(null);
  const [state, setState] = useState<"loading" | "ok" | "gone">("loading");

  useEffect(() => {
    fetchShare(token)
      .then((c) => {
        setConv(c);
        setState(c ? "ok" : "gone");
      })
      .catch(() => setState("gone"));
  }, [token]);

  if (state === "loading") {
    return (
      <div className="app">
        <div className="main">
          <div className="chat">
            <div className="assistant-text dim">{uiText("加载中…")}</div>
          </div>
        </div>
      </div>
    );
  }
  if (state === "gone" || !conv) {
    return (
      <div className="app">
        <div className="main">
          <div className="chat">
            <div className="empty">
              <LanguageSelect />
              <h1>{uiText("分享不存在")}</h1>
              <p>{uiText("链接可能不正确，或这份分享已被删除。")}</p>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const msgs = buildMessages(conv);
  const when = new Date(conv.createdAt).toLocaleString(locale, { hour12: false });
  return (
    <div className="app">
      <div className="main">
        <header className="header">
          <div className="header-row">
            <LanguageSelect />
            <div className="header-title">
              <div className="brand">{conv.title === "对话分享" ? uiText(conv.title) : conv.title}</div>
              <div className="subtitle">{uiText("只读分享")}{conv.agentLabel ? ` · ${uiText(conv.agentLabel)}` : ""} · {when}
              </div>
            </div>
          </div>
        </header>
        {/* 不传 onSend/onSwitchScript ⇒ ::ask 选项只显示不可点、「换个剧本」不渲染 */}
        <div className="chat">
          {msgs.map((m) => (
            <Message key={m.id} m={m} />
          ))}
          <div className="share-foot">{uiText("— 本页为只读分享，无法继续对话 —")}</div>
        </div>
      </div>
    </div>
  );
}
