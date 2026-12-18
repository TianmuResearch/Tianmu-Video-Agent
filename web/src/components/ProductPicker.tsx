import { t as uiText } from "../locale";
/**
 * 「选商品」卡片：关键词搜索商品 → 选中一个商品 → 选它的一张图 → 确认。
 * 确认后由 App 把选中图作商品首帧（经代理转 data URL）、并把商品信息填进对话框。
 */
import { useState } from "react";
import { proxyImage, searchProducts, type ProductItem } from "../api";

export function ProductPicker({
  onPick,
  onClose,
}: {
  onPick: (product: ProductItem, imageUrl: string) => void;
  onClose: () => void;
}) {
  const [q, setQ] = useState("");
  const [list, setList] = useState<ProductItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState<ProductItem | null>(null);
  const [img, setImg] = useState<string>(""); // 选中的图 URL

  const run = async () => {
    if (!q.trim()) return;
    setLoading(true);
    setErr("");
    setSel(null);
    setImg("");
    try {
      const r = await searchProducts(q.trim());
      setList(r);
      if (!r.length) setErr(uiText("没搜到商品，换个关键词试试。"));
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setList([]);
    } finally {
      setLoading(false);
    }
  };

  const pickProduct = (p: ProductItem) => {
    setSel(p);
    setImg(p.mainImage || p.images?.[0] || "");
  };

  const gallery = sel ? (sel.images?.length ? sel.images : sel.mainImage ? [sel.mainImage] : []) : [];

  return (
    <div className="wp-overlay" onClick={onClose}>
      <div className="wp-overlay-card pp-card" onClick={(e) => e.stopPropagation()}>
        <div className="wp-overlay-head">
          <span className="wp-overlay-path">{uiText("选商品 · 搜到后选一张图带进对话框")}</span>
          <button className="ws-btn" onClick={onClose}>{uiText("关闭")}</button>
        </div>

        <div className="pp-search">
          <input
            className="pp-input"
            placeholder={uiText("搜索商品关键词，如：连衣裙 / 保温杯")}
            value={q}
            autoFocus
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") run();
            }}
          />
          <button className="pp-search-btn" disabled={loading || !q.trim()} onClick={run}>
            {loading ? uiText("搜索中…") : uiText("搜索")}
          </button>
        </div>
        {err ? <div className="sh-err">{err}</div> : null}

        <div className="pp-body">
          {/* 左：淘宝式搜索列表（行：图 + 标题 + 价格 + 好评/属性摘要） */}
          <div className="pp-list">
            {list.map((p) => (
              <div
                key={p.itemId}
                className={`pp-row${sel?.itemId === p.itemId ? " on" : ""}`}
                onClick={() => pickProduct(p)}
              >
                {p.mainImage ? (
                  <img className="pp-row-thumb" src={proxyImage(p.mainImage)} alt="" />
                ) : (
                  <div className="pp-row-thumb pp-noimg">{uiText("无图")}</div>
                )}
                <div className="pp-row-main">
                  <div className="pp-row-title">{p.title || p.itemId}</div>
                  <div className="pp-row-price">
                    {p.price ? <span className="pp-cur">¥{p.price}</span> : null}
                    {p.originalPrice ? <span className="pp-orig">¥{p.originalPrice}</span> : null}
                  </div>
                  <div className="pp-row-sub">
                    {p.commentCount ? <span>♥{p.commentCount}</span> : null}
                    {p.spec ? <span className="pp-row-spec">{p.spec}</span> : null}
                  </div>
                </div>
              </div>
            ))}
            {!list.length && !loading ? <div className="wp-empty">{uiText("输入关键词搜索商品")}</div> : null}
          </div>

          {/* 右：全信息详情，点开保留所有字段 */}
          {sel ? (
            <div className="pp-detail">
              <div className="pp-gallery">
                {gallery.map((u) => (
                  <img
                    key={u}
                    className={`pp-g${img === u ? " on" : ""}`}
                    src={proxyImage(u)}
                    alt=""
                    onClick={() => setImg(u)}
                  />
                ))}
              </div>
              <div className="pp-gallery-hint">{uiText("↑ 点选一张作商品首帧（已选中带框的那张）")}</div>

              <div className="pp-detail-title">{sel.title || sel.itemId}</div>
              <div className="pp-detail-price">
                {sel.price ? <span className="pp-cur-lg">¥{sel.price}</span> : null}
                {sel.originalPrice ? <span className="pp-orig">{uiText("原价 ¥")}{sel.originalPrice}</span> : null}
              </div>

              <dl className="pp-fields">
                {(
                  [
                    [uiText("商品ID"), sel.itemId],
                    [uiText("规格"), sel.spec],
                    [uiText("属性"), sel.attrs],
                    [uiText("服务/权益"), sel.service],
                    // 详情面板是"看全量"的地方，好评率与好评数都留；
                    // reviews 是评价**正文**拼接，之前当"评价数"渲染是错的
                    [uiText("好评数"), sel.commentCount],
                    [uiText("好评率"), sel.goodRate],
                    [uiText("优质评价"), sel.reviews],
                  ] as [string, string | undefined][]
                )
                  .filter(([, v]) => v)
                  .map(([k, v]) => (
                    <div key={k} className="pp-field">
                      <dt>{k}</dt>
                      <dd>{v}</dd>
                    </div>
                  ))}
                {sel.link ? (
                  <div className="pp-field">
                    <dt>{uiText("链接")}</dt>
                    <dd>
                      <a href={sel.link} target="_blank" rel="noreferrer">{uiText("查看商品详情页 ↗")}</a>
                    </dd>
                  </div>
                ) : null}
              </dl>

              <button className="pp-confirm" disabled={!img} onClick={() => onPick(sel, img)}>{uiText("用这个商品 + 选中图带进对话框")}</button>
            </div>
          ) : (
            <div className="pp-detail pp-detail-empty">
              <div className="wp-empty">{uiText("选左侧一个商品看完整信息")}</div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
