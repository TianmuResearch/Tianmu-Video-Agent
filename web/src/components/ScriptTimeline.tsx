/**
 * 分镜时间轴 —— 剧本最有信息量的部分，一眼看清"这条剧本把时间花在哪"。
 *
 * 每条剧本的 SKILL.md 里都有一张「时间/画面/运镜/口播」表格，但以 markdown 表格呈现时几乎没人读。
 * 这里按每拍时长配比画成色条，卡片、详情页、对话回执卡三处共用。
 *
 * 配色按"位置"而非"名字"：首拍=钩子色，末拍=催单色，中间铺开。
 * 剧本的拍数并不固定（4 拍的类目范式、5 拍的剧情反转、6 拍的 HTML 动效都有），
 * 按名字查表会漏，按位置分配对任意拍数都成立。
 */
import type { Beat } from "../api";

const SEG_CLASS = ["s1", "s2", "s3", "s4"] as const;

/** 给第 i 拍（共 n 拍）分配色号：首=钩子，末=催单，中间在 s2/s3 之间交替 */
function segClass(i: number, n: number): string {
  if (i === 0) return SEG_CLASS[0];
  if (i === n - 1) return SEG_CLASS[3];
  return SEG_CLASS[1 + ((i - 1) % 2)];
}

export function ScriptTimeline({
  beats,
  size = "md",
}: {
  beats: Beat[];
  /** sm=卡片底部的纯色条（无文字）；md=带时间与名称的完整轴 */
  size?: "sm" | "md";
}) {
  if (!beats.length) return null;
  return (
    <div className={`sc-tl sc-tl-${size}`}>
      {beats.map((b, i) => (
        <div
          key={`${b.at}-${i}`}
          className={`sc-tl-seg ${segClass(i, beats.length)}`}
          style={{ flexGrow: b.span }}
          title={`${b.at}s ${b.name}`}
        >
          {size === "md" ? (
            <>
              <span className="sc-tl-at">{b.at}s</span>
              <span className="sc-tl-name">{b.name}</span>
            </>
          ) : null}
        </div>
      ))}
    </div>
  );
}
