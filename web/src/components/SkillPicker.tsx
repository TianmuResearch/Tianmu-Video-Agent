import { t as uiText } from "../locale";
/**
 * 「做同款」选择器（对话框上方打开）：只列 custom-* 技能模板，
 * 按四维 tag（适用品类/内容体裁/卖点角度/视听语言）树形筛选 + 关键词搜索，单选一个。
 * 视听语言按行业要素 7 组折叠展示；有视频示例的技能显示可播放缩略。
 * 选中后由 App 在发送时注入「请用【X】技能」前缀，强制本轮照该模板出片。
 */
import { useEffect, useMemo, useState } from "react";
import { fetchSkillHub, withBase, type InstalledSkill, type SkillTags } from "../api";
import { DIMS, groupAvValues } from "../skillTaxonomy";

const ALL_TAG_VALUES = (t?: SkillTags): string[] =>
  t ? [...t.category, ...t.genre, ...t.angle, ...t.av] : [];

type Sel = Record<keyof SkillTags, Set<string>>;
const emptySel = (): Sel => ({ category: new Set(), genre: new Set(), angle: new Set(), av: new Set() });

export function SkillPicker({
  current,
  onPick,
  onClose,
}: {
  current?: string;
  onPick: (name: string, label: string) => void;
  onClose: () => void;
}) {
  const [skills, setSkills] = useState<InstalledSkill[]>([]);
  const [q, setQ] = useState("");
  const [sel, setSel] = useState<Sel>(emptySel());
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState(""); // 点视频预览：示例视频 URL

  useEffect(() => {
    fetchSkillHub()
      .then((r) => setSkills(r.installed.filter((s) => s.name.startsWith("custom-"))))
      .finally(() => setLoading(false));
  }, []);

  // 各维度去重后的值 + 计数
  const facetValues = useMemo(() => {
    const m: Record<keyof SkillTags, Map<string, number>> = {
      category: new Map(),
      genre: new Map(),
      angle: new Map(),
      av: new Map(),
    };
    for (const s of skills) {
      for (const f of DIMS) {
        for (const v of s.tags?.[f.key] ?? []) m[f.key].set(v, (m[f.key].get(v) ?? 0) + 1);
      }
    }
    return m;
  }, [skills]);

  const toggleTag = (facet: keyof SkillTags, v: string) =>
    setSel((prev) => {
      const next = { ...prev, [facet]: new Set(prev[facet]) };
      next[facet].has(v) ? next[facet].delete(v) : next[facet].add(v);
      return next;
    });

  const anySel = DIMS.some((f) => sel[f.key].size);

  // 筛选：每个维度内 OR、维度间 AND；再叠加搜索词（名/描述/任意 tag）
  const filtered = useMemo(() => {
    const kw = q.trim().toLowerCase();
    return skills.filter((s) => {
      for (const f of DIMS) {
        const want = sel[f.key];
        if (want.size) {
          const have = s.tags?.[f.key] ?? [];
          if (![...want].some((v) => have.includes(v))) return false;
        }
      }
      if (!kw) return true;
      const hay = [s.name, s.description ?? "", ...ALL_TAG_VALUES(s.tags)].join(" ").toLowerCase();
      return hay.includes(kw);
    });
  }, [skills, sel, q]);

  return (
    <div className="wp-overlay" onClick={onClose}>
      <div className="wp-overlay-card sp-card" onClick={(e) => e.stopPropagation()}>
        <div className="wp-overlay-head">
          <span className="wp-overlay-path">{uiText("做同款 · 选一个模板照它出片")}</span>
          <button className="ws-btn" onClick={onClose}>{uiText("关闭")}</button>
        </div>

        <div className="sp-body">
          <aside className="sp-facets">
            <input
              className="sp-search"
              placeholder={uiText("搜索技能名 / 描述 / 标签")}
              value={q}
              onChange={(e) => setQ(e.target.value)}
            />
            {DIMS.map((f) => {
              const counts = facetValues[f.key];
              const vals = [...counts.entries()].sort((a, b) => b[1] - a[1]);
              const tagBtn = (v: string) => (
                <button
                  key={uiText(v)}
                  className={`sp-tag${sel[f.key].has(v) ? " on" : ""}`}
                  onClick={() => toggleTag(f.key, v)}
                >
                  {uiText(v)} <span className="sp-tag-n">{counts.get(v)}</span>
                </button>
              );
              return (
                <div key={f.key} className="sp-facet">
                  <div className="sp-facet-title">{uiText(f.label)}</div>
                  {!vals.length ? (
                    <div className="sp-facet-empty">{uiText("暂无")}</div>
                  ) : f.key === "av" ? (
                    // 视听语言按 7 组折叠展示（只显示有值的组）
                    groupAvValues(vals.map(([v]) => v)).map((g) => (
                      <details key={uiText(g.group)} className="sp-avgroup" open>
                        <summary>{uiText(g.group)}</summary>
                        <div className="sp-tags">{g.values.map(tagBtn)}</div>
                      </details>
                    ))
                  ) : (
                    <div className="sp-tags">{vals.map(([v]) => tagBtn(v))}</div>
                  )}
                </div>
              );
            })}
            {anySel ? (
              <button className="sp-clear" onClick={() => setSel(emptySel())}>{uiText("清空筛选")}</button>
            ) : null}
          </aside>

          <div className="sp-list">
            {loading ? <div className="wp-empty">{uiText("加载中…")}</div> : null}
            {!loading && !skills.length ? (
              <div className="wp-empty">{uiText("还没有自建技能模板。用「沉淀技能」把跑通的出片配方存成模板。")}</div>
            ) : null}
            {!loading && skills.length && !filtered.length ? (
              <div className="wp-empty">{uiText("没有匹配的技能，换个筛选/关键词试试。")}</div>
            ) : null}
            {filtered.map((s) => (
              <div key={s.name} className={`sp-item${current === s.name ? " on" : ""}`}>
                {s.exampleUrl ? (
                  // 点视频=预览（放大播放）；#t=0.1 让未播放前也显示首帧
                  <div className="sp-example-wrap" onClick={() => setPreview(s.exampleUrl!)} title={uiText("点击预览示例视频")}>
                    <video
                      className="sp-example"
                      src={`${withBase(s.exampleUrl)}#t=0.1`}
                      muted
                      playsInline
                      preload="metadata"
                    />
                    <span className="sp-play">▶</span>
                  </div>
                ) : null}
                <div className="sp-item-main">
                  <div className="sp-item-name">{s.name}</div>
                  <div className="sp-item-desc">{s.description || uiText("（无描述）")}</div>
                  <div className="sp-item-tags">
                    {DIMS.flatMap((f) =>
                      (s.tags?.[f.key] ?? []).map((v) => (
                        <span key={`${f.key}-${uiText(v)}`} className={`sp-mini sp-mini-${f.key}`}>
                          {uiText(v)}
                        </span>
                      )),
                    )}
                  </div>
                  <button className="sp-use" onClick={() => onPick(s.name, s.name)}>{uiText("使用这个剧本")}</button>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* 视频预览浮层 */}
        {preview ? (
          <div className="sp-preview-overlay" onClick={() => setPreview("")}>
            <video
              className="sp-preview-video"
              src={withBase(preview)}
              controls
              autoPlay
              playsInline
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
