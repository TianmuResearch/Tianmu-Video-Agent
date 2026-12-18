import { t as uiText } from "../locale";
/**
 * 分镜头脚本拆解表 —— 一条参考样片的逐镜拆解。
 *
 * 与剧本的 `beats` 是两个层级，别混：
 *   beats      = 剧本层面的结构骨架（4–6 拍，是范式，换商品不变）
 *   storyboard = 具体样片的逐镜实录（N 镜，是实例，每条样片各不相同）
 *
 * 列参照专业分镜表。对 AIGC 场景做了适配：「演员/服装/道具」在这里是首帧与 prompt 的画面要素，
 * 「拍摄顺序」是建议的生成顺序——同一场次共用人物设定与首帧，连着生成才好保一致性。
 */
import { useEffect, useState } from "react";
import { fetchStoryboard, type Shot, type Storyboard } from "../api";

/** 场次配色：同一拍摄单元同色，扫表时靠它分组 */
const SCENE_COLORS = ["var(--beat-hook)", "var(--beat-detail)", "var(--beat-scene)", "var(--beat-cta)"];

function sceneColor(scenes: Storyboard["scenes"], id?: string): string | undefined {
  if (!id) return undefined;
  const i = scenes.findIndex((s) => s.id === id);
  return i >= 0 ? SCENE_COLORS[i % SCENE_COLORS.length] : undefined;
}

function Row({ s, scenes }: { s: Shot; scenes: Storyboard["scenes"] }) {
  const col = sceneColor(scenes, s.scene);
  return (
    <tr className={s.star ? "sb-star" : undefined}>
      <td className="sb-no">
        <span className="sb-scene" style={col ? { background: col } : undefined}>
          {s.scene || "—"}
        </span>
        <b>{s.no}</b>
        {s.shootOrder != null ? <i>{uiText("拍摄")} {s.shootOrder}</i> : null}
      </td>
      <td className="sb-time">
        {s.start.toFixed(1)}–{s.end.toFixed(1)}
        <i>{s.dur.toFixed(2)}s</i>
      </td>
      <td className="sb-still">
        {s.still ? <img src={s.still} alt={`${uiText("镜")}${s.no}`} loading="lazy" /> : <span className="sb-nostill">—</span>}
      </td>
      <td className="sb-craft">
        {s.shotSize ? <span><em>{uiText("景别")}</em>{s.shotSize}</span> : null}
        {s.angle ? <span><em>{uiText("角度")}</em>{s.angle}</span> : null}
        {s.camera ? <span><em>{uiText("运镜")}</em>{s.camera}</span> : null}
        {s.location ? <span><em>{uiText("场景")}</em>{s.location}</span> : null}
      </td>
      <td className="sb-craft">
        {s.cast ? <span><em>{uiText("演员")}</em>{s.cast}</span> : null}
        {s.wardrobe ? <span><em>{uiText("服装")}</em>{s.wardrobe}</span> : null}
        {s.props ? <span><em>{uiText("道具")}</em>{s.props}</span> : null}
      </td>
      <td className="sb-content">
        {s.action ? <p className="sb-act">{s.action}</p> : null}
        {s.line ? (
          <p className="sb-line">
            {s.line}
            {s.speaker ? <i>— {s.speaker}</i> : null}
          </p>
        ) : null}
      </td>
      <td className="sb-note">
        {s.star ? <span className="sb-starmark">★</span> : null}
        {s.note || <span className="sb-todo">{uiText("待标注")}</span>}
      </td>
    </tr>
  );
}

export function StoryboardTable({ script, sample }: { script: string; sample: string }) {
  const [sb, setSb] = useState<Storyboard | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    fetchStoryboard(script, sample)
      .then(setSb)
      .finally(() => setLoading(false));
  }, [script, sample]);

  if (loading) return <div className="wp-empty">{uiText("读取分镜表…")}</div>;
  if (!sb) return <div className="wp-empty">{uiText("这条样片还没有分镜表")}</div>;

  const { meta } = sb;
  return (
    <div className="sb">
      <div className="sb-head">
        <span className="sb-stat">
          <b>{meta.shotCount}</b> {uiText("镜 · 全长")} <b>{meta.duration.toFixed(1)}s</b> {uiText("· 均镜")}{" "}
          <b>{meta.avgShot.toFixed(2)}s</b> · {meta.width}×{meta.height} {meta.fps}fps
        </span>
        {!sb.annotated ? (
          <span className="sb-badge warn">{uiText("仅机械骨架 · 手法列待标注")}</span>
        ) : (
          <span className="sb-badge ok">{uiText("已标注")}</span>
        )}
      </div>

      {sb.scenes.length ? (
        <div className="sb-scenes">
          {sb.scenes.map((sc, i) => (
            <span key={sc.id} className="sb-scenechip">
              <i style={{ background: SCENE_COLORS[i % SCENE_COLORS.length] }} />
              {sc.id} {sc.name}
              {sc.note ? <em>{sc.note}</em> : null}
            </span>
          ))}
        </div>
      ) : null}

      <div className="sb-tw">
        <table>
          <thead>
            <tr>
              <th>{uiText("场次 / 镜号")}</th><th>{uiText("时间")}</th><th>{uiText("参照图")}</th>
              <th>{uiText("景别 · 角度 · 运镜")}</th><th>{uiText("演员 · 服装 · 道具")}</th>
              <th>{uiText("内容（画面 / 台词）")}</th><th>{uiText("备注")}</th>
            </tr>
          </thead>
          <tbody>
            {sb.shots.map((s) => (
              <Row key={s.no} s={s} scenes={sb.scenes} />
            ))}
          </tbody>
        </table>
      </div>

      {meta.cutMethod ? <p className="sb-foot">{uiText("镜头边界：")}{meta.cutMethod}</p> : null}
      {sb.summary
        ? Object.entries(sb.summary).map(([k, v]) => (
            <p key={k} className="sb-foot">{v}</p>
          ))
        : null}
    </div>
  );
}
