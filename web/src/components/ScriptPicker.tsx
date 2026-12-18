import { t as uiText, useLanguage } from "../locale";
/**
 * 剧本选择弹层 —— 输入框的「🎬 剧本」和对话回执卡的「换个剧本」共用同一个。
 *
 * 这是轻量选择器，不是剧本库：只给最短路径（推荐 / 最近 / 搜索结果），
 * 想慢慢逛的走「浏览完整剧本库 →」。顶部的「为当前商品推荐」用服务端确定性预筛
 * （matchScripts，不调模型、无费用），先给建议再让人挑。
 */
import { useEffect, useMemo, useState } from "react";
import { fetchScripts, matchScripts, type ScriptMeta } from "../api";

function Row({ s, why, onPick }: { s: ScriptMeta; why?: string; onPick: () => void }) {
  return (
    <div className="sp-row" onClick={onPick}>
      <span className="sp-sq">{s.coverUrl ? <img src={s.coverUrl} alt="" loading="lazy" /> : null}</span>
      <span className="sp-tx">
        <b>{s.title}</b>
        <s>
          {s.duration}s · {s.beats.map((b) => b.name).join("→") || s.category.join("/")}
        </s>
      </span>
      {why ? <span className="sp-why">{why}</span> : null}
    </div>
  );
}

export function ScriptPicker({
  /** 当前输入框里的文字 + 已知商品信息，用于「为当前商品推荐」 */
  contextText,
  onPick,
  onClose,
  onBrowseAll,
  backend,
}: {
  contextText: string;
  onPick: (s: ScriptMeta) => void;
  onClose: () => void;
  onBrowseAll: () => void;
  /** 当前智能体的视频后端：按其档位（advanced/budget）过滤候选剧本 */
  backend?: string;
}) {
  const locale = useLanguage();
  const [scripts, setScripts] = useState<ScriptMeta[]>([]);
  const [recent, setRecent] = useState<string[]>([]);
  const [recommended, setRecommended] = useState<{ script: ScriptMeta; reason: string }[]>([]);
  const [q, setQ] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    let active = true;
    fetchScripts(backend)
      .then((r) => {
        if (!active) return;
        setScripts(r.scripts);
        setRecent(r.recent);
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [backend, locale]);

  // 有商品线索才推荐；没线索就别摆一个假的「推荐」分区
  useEffect(() => {
    const text = contextText.trim();
    if (!text) return setRecommended([]);
    let alive = true;
    matchScripts({ text, backend }).then((r) => {
      if (alive) setRecommended(r.slice(0, 3).map((c) => ({ script: c.script, reason: c.reason })));
    });
    return () => {
      alive = false;
    };
  }, [contextText, backend, locale]);

  const results = useMemo(() => {
    const kw = q.trim().toLowerCase();
    if (!kw) return [];
    return scripts
      .filter((s) =>
        [s.title, s.summary, s.name, ...s.tags, ...s.keywords, ...s.category]
          .join(" ")
          .toLowerCase()
          .includes(kw),
      )
      .slice(0, 8);
  }, [q, scripts]);

  const recentList = useMemo(
    () =>
      recent
        .map((n) => scripts.find((s) => s.name === n))
        .filter((s): s is ScriptMeta => !!s)
        .slice(0, 4),
    [recent, scripts],
  );

  // 没搜索、没推荐、没历史时，给点东西看：库里排最前的几条
  const fallback = useMemo(() => scripts.slice(0, 5), [scripts]);

  return (
    <>
      <div className="sp-scrim" onClick={onClose} />
      <div className="sp-pop" onClick={(e) => e.stopPropagation()}>
        <div className="sp-head">
          <span className="sp-title">{uiText("选择剧本")}</span>
          <button className="sp-browse" onClick={onBrowseAll}>{uiText("浏览完整剧本库 →")}</button>
        </div>
        <input
          className="sp-search"
          autoFocus
          value={q}
          placeholder={uiText("搜剧本、类目、卖点…")}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="sp-list">
          {loading ? <div className="wp-empty">{uiText("加载中…")}</div> : null}

          {q.trim() ? (
            results.length ? (
              results.map((s) => <Row key={s.name} s={s} onPick={() => onPick(s)} />)
            ) : (
              <div className="wp-empty">{uiText("没搜到，换个词试试")}</div>
            )
          ) : (
            <>
              {recommended.length ? (
                <>
                  <div className="sp-sec">{uiText("为当前商品推荐")}</div>
                  {recommended.map((r) => (
                    <Row
                      key={r.script.name}
                      s={r.script}
                      why={r.reason !== uiText("无明确命中") ? r.reason : undefined}
                      onPick={() => onPick(r.script)}
                    />
                  ))}
                </>
              ) : null}
              {recentList.length ? (
                <>
                  <div className="sp-sec">{uiText("最近使用")}</div>
                  {recentList.map((s) => (
                    <Row key={s.name} s={s} onPick={() => onPick(s)} />
                  ))}
                </>
              ) : null}
              {!recommended.length && !recentList.length && !loading ? (
                <>
                  <div className="sp-sec">{uiText("剧本库")}</div>
                  {fallback.map((s) => (
                    <Row key={s.name} s={s} onPick={() => onPick(s)} />
                  ))}
                </>
              ) : null}
            </>
          )}
        </div>
        <div className="sp-foot">{uiText("不选也行 —— 发送后 AI 会按商品自动匹配，并在对话里告诉你用了哪条")}</div>
      </div>
    </>
  );
}
