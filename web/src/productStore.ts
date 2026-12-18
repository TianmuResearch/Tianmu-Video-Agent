/**
 * 商品明细库（按 itemId）。search_products 的结果经 SSE 存入这里，
 * 供助手回复里的 ::product{id} / ::compare{ids} 标记查真实数据渲染卡片。
 * 模块级单例：append-only，读时取最新；避免 context/props 层层穿透。
 *
 * **持久化**：消息本身存在 localStorage、刷新后会恢复，但商品明细只走 SSE 内存态——
 * 于是刷新后卡片全变成「明细未加载」。这里把**卡片渲染要用的字段**做成精简快照一并落盘：
 * attrs/reviews/images 这些动辄几 KB 的字段不存（只有分析阶段用得上，且分析已经发生过了），
 * 否则几十个商品就能把 localStorage 配额撑爆。
 */
import type { ProductItem } from "./api";

const KEY = "tianmu.products";
/** 快照最多存多少条（按插入序保留最新的）——够覆盖近期若干轮会话的卡片 */
const MAX = 400;

/** 快照里保留的字段 = ProductCard + CompareTable 真正会读的那些 */
type Slim = Pick<
  ProductItem,
  "itemId" | "title" | "link" | "mainImage" | "price" | "originalPrice" | "goodRate" | "commentCount"
>;

const slimOf = (p: ProductItem): Slim => ({
  itemId: p.itemId,
  title: p.title,
  link: p.link,
  mainImage: p.mainImage,
  price: p.price,
  originalPrice: p.originalPrice,
  goodRate: p.goodRate,
  commentCount: p.commentCount,
});

const store = new Map<string, ProductItem>();

// 启动即把上次的快照灌回内存；快照坏了/没有就当空的，不影响本次会话
try {
  const raw = localStorage.getItem(KEY);
  if (raw) {
    for (const p of JSON.parse(raw) as Slim[]) {
      if (p && p.itemId != null) store.set(String(p.itemId), p as ProductItem);
    }
  }
} catch {
  /* ignore */
}

function persist(): void {
  const slim = [...store.values()].map(slimOf).slice(-MAX); // Map 是插入序，末尾最新
  try {
    localStorage.setItem(KEY, JSON.stringify(slim));
  } catch {
    // 配额满：只留最近 1/4 再试一次；仍失败就放弃（退化回「刷新后未加载」，不影响当前会话）
    try {
      localStorage.setItem(KEY, JSON.stringify(slim.slice(-Math.floor(MAX / 4))));
    } catch {
      /* ignore */
    }
  }
}

export function putProducts(list: ProductItem[]): void {
  let changed = false;
  for (const p of list) {
    if (p && p.itemId != null) {
      store.set(String(p.itemId), p);
      changed = true;
    }
  }
  if (changed) persist();
}

export function getProduct(id: string): ProductItem | undefined {
  return store.get(String(id));
}
