import { t as uiText } from "../locale";
/**
 * 输入框里打 `/` 唤出的技能补全菜单。
 *
 * 与「🎬 做同款」那个弹层（SkillPicker）的分工：
 * - SkillPicker 是**浏览**——按四维 tag 树形筛选、看示例视频，只列 `custom-*` 模板；
 * - 这个是**直达**——已经知道要哪个技能时，打两个字母选中，列**全部已装技能**
 *   （含 video-generation、food-tvc-ltx 这些非 custom 的能力型技能）。
 *
 * 只在输入框内容形如 `/关键词`（首字符是 `/`、且还没打空格）时出现。
 * 不做「任意位置触发」：技能名里没有空格，但正文里 `3/5`、`和/或` 这类斜杠很常见，
 * 任意位置触发会在正常打字时频繁弹出来挡视线。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { fetchSkillHub, type InstalledSkill } from "../api";

/** 输入框内容 → 待补全的关键词；不处于补全态返回 null */
export function slashQuery(input: string): string | null {
  const m = /^\/([^\s]*)$/.exec(input);
  return m ? m[1] : null;
}

/** 描述取第一句：技能的 description 动辄两三百字，菜单里只需要一句话认出它是什么 */
function oneLine(d?: string): string {
  const s = (d ?? "").replace(/\s+/g, " ").trim();
  const cut = s.search(/[。；]/);
  return cut > 0 ? s.slice(0, cut) : s.slice(0, 60);
}

function score(s: InstalledSkill, q: string): number {
  if (!q) return 0;
  const name = s.name.toLowerCase();
  const desc = (s.description ?? "").toLowerCase();
  if (name.startsWith(q)) return 3; // 名字前缀最强
  if (name.includes(q)) return 2;
  if (desc.includes(q)) return 1; // 中文关键词多半落在描述里（「食品」「拆解」）
  return -1;
}

export function SlashSkills({
  query,
  onPick,
  onClose,
}: {
  query: string;
  onPick: (name: string) => void;
  onClose: () => void;
}) {
  const [all, setAll] = useState<InstalledSkill[]>([]);
  const [sel, setSel] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);

  // 只拉一次：技能清单在一次会话里不会变，每敲一个字母重拉会闪
  useEffect(() => {
    fetchSkillHub()
      .then((r) => setAll(r.installed))
      .catch(() => setAll([]));
  }, []);

  const hits = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all
      .map((s) => ({ s, n: score(s, q) }))
      .filter((x) => x.n >= 0)
      .sort((a, b) => b.n - a.n || a.s.name.localeCompare(b.s.name))
      .slice(0, 8)
      .map((x) => x.s);
  }, [all, query]);

  // 关键词变了就把高亮拨回第一条，否则会停在一个已经被筛掉的位置上
  useEffect(() => setSel(0), [query]);

  /**
   * 键盘在 window 上监听、且用 capture：输入框自己的 onKeyDown 里已经绑了
   * Enter=发送，不抢在它前面就会「按回车直接把 `/food` 当消息发出去」。
   */
  useEffect(() => {
    const on = (e: KeyboardEvent) => {
      if (!hits.length) return;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        e.stopPropagation();
        setSel((i) => (i + (e.key === "ArrowDown" ? 1 : hits.length - 1)) % hits.length);
      } else if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        e.stopPropagation();
        onPick(hits[Math.min(sel, hits.length - 1)].name);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", on, true);
    return () => window.removeEventListener("keydown", on, true);
  }, [hits, sel, onPick, onClose]);

  // 选中项滚进可视区（列表最多 8 条，超出时靠这个跟手）
  useEffect(() => {
    boxRef.current?.querySelector<HTMLElement>(".ss-item-on")?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  if (!hits.length) {
    return (
      <div className="ss-box">
        <div className="ss-empty">{uiText("没有匹配的技能")}{query ? `：${query}` : ""}</div>
      </div>
    );
  }

  return (
    <div className="ss-box" ref={boxRef}>
      <div className="ss-head">{uiText("选个技能直接用")} <span className="ss-kbd">↑↓</span> {uiText("选")} <span className="ss-kbd">Enter</span> {uiText("确认")}<span className="ss-kbd">Esc</span> {uiText("取消")}</div>
      {hits.map((s, i) => (
        <button
          key={s.name}
          className={i === sel ? "ss-item ss-item-on" : "ss-item"}
          onMouseEnter={() => setSel(i)}
          onClick={() => onPick(s.name)}
        >
          <span className="ss-name">{s.name}</span>
          <span className="ss-desc">{oneLine(s.description)}</span>
        </button>
      ))}
    </div>
  );
}
