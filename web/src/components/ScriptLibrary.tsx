import { t as uiText, useLanguage } from "../locale";
/**
 * 剧本库 —— 面向商家的创作资产目录：按商品类目导航 + 检索 + 详情。
 *
 * 与「工具和技能 Hub」是两类东西，刻意分开：
 *   Hub 管的是**智能体的工作方式**（能力技能、工具），是管理员心智，动作是装/卸；
 *   剧本库管的是**商家挑的创作内容**，动作是"这次用哪条"，用完即走，不涉及安装态。
 *
 * 类目树把没有剧本的类目也列出来并标灰：对商家是诚实的预期，对运营是一张铺量看板。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { fetchScript, fetchScripts, type CategoryNode, type Sample, type ScriptMeta } from "../api";
import { ScriptTimeline } from "./ScriptTimeline";
import { StoryboardTable } from "./StoryboardTable";

type Sort = "recommended" | "used" | "recent";

/**
 * 卡片封面。悬停即静音试播首条样片——商家判断剧本靠的是「成片长什么样」，
 * 让他不点进详情就能看到，是这个库最要紧的一件事。
 */
function Thumb({ s }: { s: ScriptMeta }) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const primary = s.samples[0];

  const play = () => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = 0;
    void v.play().catch(() => {});
  };
  const stop = () => {
    const v = videoRef.current;
    if (!v) return;
    v.pause();
    v.currentTime = 0;
  };

  return (
    <div className="sc-thumb" onMouseEnter={play} onMouseLeave={stop}>
      {/* 直接用样片作预览：#t=0.1 painting 首帧当封面（不再单独维护 cover.jpg），悬停即播 */}
      {primary ? (
        <video ref={videoRef} src={`${primary.url}#t=0.1`} muted playsInline loop preload="metadata" />
      ) : null}
      {primary ? <span className="sc-thumb-play" aria-hidden="true" /> : null}
      <span className="sc-thumb-dur">{s.duration}s</span>
      {s.used > 0 ? <span className="sc-thumb-used">{uiText("用过")} {s.used}</span> : null}
      {s.samples.length > 1 ? <span className="sc-thumb-n">{s.samples.length} {uiText("条样片")}</span> : null}
      {!s.samples.length ? <span className="sc-thumb-nosample">{uiText("待补样片")}</span> : null}
      <div className="sc-thumb-strip">
        <ScriptTimeline beats={s.beats} size="sm" />
      </div>
    </div>
  );
}

function ScriptCard({
  s,
  onOpen,
  onUse,
}: {
  s: ScriptMeta;
  onOpen: () => void;
  onUse: () => void;
}) {
  return (
    <article className="sc-card" onClick={onOpen}>
      <Thumb s={s} />
      <div className="sc-card-b">
        <div className="sc-card-t">{s.title}</div>
        <div className="sc-card-d">{s.summary || s.description.slice(0, 40)}</div>
        <div className="sc-card-m">
          {s.category[1] ? <i>{s.category[1]}</i> : null}
          {s.tags.slice(0, 2).map((t) => (
            <i key={t}>{t}</i>
          ))}
          {s.origin === "tenant" ? <i className="mine">{uiText("我的")}</i> : null}
        </div>
        <button
          className="sc-use"
          onClick={(e) => {
            e.stopPropagation();
            onUse();
          }}
        >{uiText("用这条剧本")}</button>
      </div>
    </article>
  );
}

/**
 * 详情页的样片区：一个播放器 + 一排可切换的样片。
 * 同一条剧本常有几种拍法（上脚走位 / 真人测评 / 剧情），并排让人挑着看比只放一条有用。
 */
function SampleViewer({
  samples,
  i,
  setI,
}: {
  samples: Sample[];
  i: number;
  setI: (n: number) => void;
}) {
  const cur = samples[i];

  if (!cur) {
    return (
      <div className="sc-sample sc-sample-empty">{uiText("暂无样片")}<span>{uiText("用这条剧本出一条成片后即可补上")}</span>
      </div>
    );
  }
  return (
    <>
      <video className="sc-sample" src={cur.url} controls playsInline preload="metadata" />
      {samples.length > 1 ? (
        <div className="sc-sample-tabs">
          {samples.map((s, n) => (
            <button
              key={s.file}
              className={`sc-sample-tab${n === i ? " on" : ""}`}
              onClick={() => setI(n)}
            >
              {s.label}
              {s.storyboardAnnotated ? <span className="sc-sb-dot" title={uiText("已有标注好的分镜表")} /> : null}
            </button>
          ))}
        </div>
      ) : (
        <div className="sc-sample-cap">{cur.label}</div>
      )}
    </>
  );
}

/** 详情：时间轴 + 输入清单 + SKILL.md 全文 */
function ScriptDetail({
  name,
  onBack,
  onUse,
}: {
  name: string;
  onBack: () => void;
  onUse: (id: string) => void;
}) {
  const locale = useLanguage();
  const [data, setData] = useState<{ script: ScriptMeta; body: string } | null>(null);
  const [loading, setLoading] = useState(true);
  // 选中的样片：右侧播放器与「分镜表」视图共用同一个下标
  const [sampleIdx, setSampleIdx] = useState(0);
  const [tab, setTab] = useState<"paradigm" | "storyboard">("paradigm");

  useEffect(() => {
    setLoading(true);
    setSampleIdx(0);
    setTab("paradigm");
    let active = true;
    fetchScript(name)
      .then(result => { if (active) setData(result); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [name, locale]);

  if (loading) return <div className="wp-empty">{uiText("读取中…")}</div>;
  if (!data) return <div className="wp-empty">{uiText("找不到这条剧本")}</div>;
  const s = data.script;
  const curSample = s.samples[sampleIdx];

  return (
    <div className="sc-detail">
      <div className="sc-detail-head">
        <button className="sc-back" onClick={onBack}>{uiText("← 返回")}</button>
        <div className="sc-detail-title">{s.title}</div>
        <span className="sc-chip">{s.category.join(" / ")}</span>
        <span className="sc-chip">
          {s.duration}s · {s.ratio}
        </span>
        <span className="sc-chip">{s.pipeline === "html-motion" ? uiText("HTML 动效") : uiText("图生视频")}</span>
        <button className="sc-use sc-use-lg" onClick={() => onUse(s.name)}>{uiText("用这条剧本做视频")}</button>
      </div>

      <div className="sc-detail-body">
        <div className="sc-detail-main">
          {/* 两个层级分开看：剧本范式是「换商品不变」的骨架，分镜表是某条样片的逐镜实录 */}
          <div className="sc-tabs">
            <button className={tab === "paradigm" ? "on" : ""} onClick={() => setTab("paradigm")}>{uiText("剧本范式")}</button>
            <button
              className={tab === "storyboard" ? "on" : ""}
              onClick={() => setTab("storyboard")}
              disabled={!curSample?.hasStoryboard}
              title={curSample?.hasStoryboard ? "" : uiText("该样片还没有分镜表")}
            >{uiText("分镜表")}{curSample?.hasStoryboard && !curSample.storyboardAnnotated ? (
                <span className="sc-tab-hint">{uiText("骨架")}</span>
              ) : null}
            </button>
            {tab === "storyboard" && curSample ? (
              <span className="sc-tab-sample">{curSample.label}</span>
            ) : null}
          </div>

          {tab === "paradigm" ? (
            <>
              <div className="sc-sec-label">{uiText("分镜时间轴 ·")} {s.duration}s</div>
              <ScriptTimeline beats={s.beats} size="md" />
              <div className="markdown skill-body sc-md">
                <ReactMarkdown remarkPlugins={[remarkGfm]}>{data.body}</ReactMarkdown>
              </div>
            </>
          ) : curSample ? (
            <StoryboardTable script={s.name} sample={curSample.file} />
          ) : (
            <div className="wp-empty">{uiText("这条剧本还没有样片")}</div>
          )}
        </div>
        <aside className="sc-detail-side">
          <SampleViewer samples={s.samples} i={sampleIdx} setI={setSampleIdx} />
          <div className="sc-sec-label">{uiText("这条剧本适合")}</div>
          <p className="sc-side-text">{s.summary}</p>
          {s.tags.length ? (
            <div className="sc-tags">
              {s.tags.map((t) => (
                <span key={t} className="sc-chip">
                  {t}
                </span>
              ))}
            </div>
          ) : null}
          <div className="sc-side-foot">
            <div>{uiText("用过")} {s.used} {uiText("次 ·")} {s.origin === "tenant" ? uiText("我的剧本") : uiText("公共剧本")}
            </div>
            <div className="sc-side-id">{s.name}</div>
          </div>
        </aside>
      </div>
    </div>
  );
}

export function ScriptLibrary({
  onClose,
  onUse,
}: {
  onClose: () => void;
  /** 选中剧本：挂到输入框作为本次创作的附件 */
  onUse: (script: ScriptMeta) => void;
}) {
  const locale = useLanguage();
  const [scripts, setScripts] = useState<ScriptMeta[]>([]);
  const [tree, setTree] = useState<CategoryNode[]>([]);
  const [recent, setRecent] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [cat, setCat] = useState<string>(""); // 选中的类目名（一级或二级）
  const [source, setSource] = useState<"" | "tenant" | "recent">("");
  const [tag, setTag] = useState<string>("");
  const [sort, setSort] = useState<Sort>("recommended");
  const [detail, setDetail] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true);
    let active = true;
    setCat("");
    setTag("");
    fetchScripts()
      .then((r) => {
        if (!active) return;
        setScripts(r.scripts);
        setTree(r.tree);
        setRecent(r.recent);
      })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [locale]);

  // 筛选项直接从数据里长出来，不写死：加了新标签的剧本自动出现在筛选栏
  const topTags = useMemo(() => {
    const freq = new Map<string, number>();
    for (const s of scripts) for (const t of s.tags) freq.set(t, (freq.get(t) ?? 0) + 1);
    return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([t]) => t);
  }, [scripts]);

  const shown = useMemo(() => {
    const kw = q.trim().toLowerCase();
    let list = scripts.filter((s) => {
      if (cat && s.category[0] !== cat && s.category[1] !== cat) return false;
      if (source === "tenant" && s.origin !== "tenant") return false;
      if (source === "recent" && !recent.includes(s.name)) return false;
      if (tag && !s.tags.includes(tag)) return false;
      if (!kw) return true;
      // 检索面覆盖商家可能输入的一切：标题、结构、类目、标签、匹配词、模型描述
      return [s.title, s.summary, s.name, s.description, ...s.tags, ...s.keywords, ...s.category]
        .join(" ")
        .toLowerCase()
        .includes(kw);
    });
    if (sort === "used") list = [...list].sort((a, b) => b.used - a.used);
    if (sort === "recent") {
      list = [...list].sort((a, b) => {
        const ia = recent.indexOf(a.name);
        const ib = recent.indexOf(b.name);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
    }
    return list;
  }, [scripts, q, cat, source, tag, sort, recent]);

  const use = (id: string) => {
    const s = scripts.find((x) => x.name === id);
    if (s) onUse(s);
  };

  return (
    <div className="wp-overlay" onClick={onClose}>
      <div className="wp-overlay-card sc-card-wrap" onClick={(e) => e.stopPropagation()}>
        {detail ? (
          <ScriptDetail name={detail} onBack={() => setDetail(null)} onUse={use} />
        ) : (
          <>
            <div className="sc-bar">
              <div className="sc-bar-title">{uiText("剧本库")}</div>
              <input
                className="sc-search"
                value={q}
                placeholder={uiText("搜剧本、卖点、结构…「显瘦」「无口播」「开箱」")}
                onChange={(e) => setQ(e.target.value)}
              />
              <select className="sc-sort" value={sort} onChange={(e) => setSort(e.target.value as Sort)}>
                <option value="recommended">{uiText("推荐排序")}</option>
                <option value="used">{uiText("用得最多")}</option>
                <option value="recent">{uiText("最近使用")}</option>
              </select>
              <button className="ws-btn" onClick={onClose}>{uiText("关闭")}</button>
            </div>

            <div className="sc-body">
              <nav className="sc-nav">
                <div className="sc-nav-head">{uiText("按类目")}</div>
                <div
                  className={`sc-nav-i${!cat && !source ? " on" : ""}`}
                  onClick={() => {
                    setCat("");
                    setSource("");
                  }}
                >
                  <span>{uiText("全部剧本")}</span>
                  <span className="n">{scripts.length}</span>
                </div>
                {tree.map((g) => (
                  <div key={g.name}>
                    <div
                      className={`sc-nav-i${cat === g.name ? " on" : ""}${g.count ? "" : " zero"}`}
                      onClick={() => {
                        setCat(cat === g.name ? "" : g.name);
                        setSource("");
                      }}
                    >
                      <span>{g.name}</span>
                      <span className="n">{g.count || uiText("缺")}</span>
                    </div>
                    {/* 展开二级：只在该一级被选中或其下有剧本时铺开，避免整棵树糊满 */}
                    {cat === g.name || g.children.some((ch) => ch.name === cat)
                      ? g.children.map((ch) => (
                          <div
                            key={ch.name}
                            className={`sc-nav-i sub${cat === ch.name ? " on" : ""}${ch.count ? "" : " zero"}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              setCat(ch.name);
                              setSource("");
                            }}
                          >
                            <span>{ch.name}</span>
                            <span className="n">{ch.count || uiText("缺")}</span>
                          </div>
                        ))
                      : null}
                  </div>
                ))}

                <div className="sc-nav-head">{uiText("按来源")}</div>
                <div
                  className={`sc-nav-i${source === "tenant" ? " on" : ""}`}
                  onClick={() => {
                    setSource(source === "tenant" ? "" : "tenant");
                    setCat("");
                  }}
                >
                  <span>{uiText("我的剧本")}</span>
                  <span className="n">{scripts.filter((s) => s.origin === "tenant").length}</span>
                </div>
                <div
                  className={`sc-nav-i${source === "recent" ? " on" : ""}`}
                  onClick={() => {
                    setSource(source === "recent" ? "" : "recent");
                    setCat("");
                  }}
                >
                  <span>{uiText("最近使用")}</span>
                  <span className="n">{recent.length}</span>
                </div>
              </nav>

              <div className="sc-main">
                <div className="sc-chips">
                  {cat ? (
                    <span className="sc-chip on" onClick={() => setCat("")}>
                      {cat} ×
                    </span>
                  ) : null}
                  {topTags.map((t) => (
                    <span
                      key={t}
                      className={`sc-chip${tag === t ? " on" : ""}`}
                      onClick={() => setTag(tag === t ? "" : t)}
                    >
                      {t}
                    </span>
                  ))}
                </div>

                {loading ? <div className="wp-empty">{uiText("加载中…")}</div> : null}
                {!loading && !shown.length ? (
                  <div className="wp-empty">{uiText("没有匹配的剧本。换个关键词，或到「工具和技能 Hub」用 distill-skill 把成功案例沉淀成新剧本。")}</div>
                ) : null}
                <div className="sc-grid">
                  {shown.map((s) => (
                    <ScriptCard
                      key={s.name}
                      s={s}
                      onOpen={() => setDetail(s.name)}
                      onUse={() => onUse(s)}
                    />
                  ))}
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
