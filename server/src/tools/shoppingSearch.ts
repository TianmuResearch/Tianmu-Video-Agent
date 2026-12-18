import { readFile } from "node:fs/promises";
import { defineTool } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export interface ProductItem {
  itemId: string;
  title: string;
  link?: string;
  mainImage?: string;
  images?: string[];
  price?: string;
  originalPrice?: string;
  attrs?: string;
  spec?: string;
  service?: string;
  goodRate?: string;
  commentCount?: string;
  reviews?: string;
}

async function catalog(): Promise<ProductItem[]> {
  const path = process.env.PRODUCT_CATALOG_FILE;
  if (!path) return [];
  const rows: unknown = JSON.parse(await readFile(path, "utf8"));
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row.title !== "string" || typeof row.itemId !== "string"))
    throw new Error("商品目录需要包含 itemId 和 title 的 JSON 数组");
  return rows;
}

export async function searchProducts(keyword: string, limit: number, _ctx: { sessionId: string }, _signal?: AbortSignal) {
  const words = keyword.trim().toLowerCase().split(/\s+/);
  return (await catalog()).filter(p => {
    const text = [p.itemId, p.title, p.attrs, p.spec].join(" ").toLowerCase();
    return words.every(word => text.includes(word));
  }).slice(0, Math.max(1, Math.min(50, limit)));
}

export function createShoppingSearchTool(ctx: { sessionId: string }) {
  return defineTool({
    name: "search_products", label: "搜索商品", description: "在用户配置的本地商品目录中搜索，用商品图和属性制作视频。",
    parameters: Type.Object({
      keyword: Type.Optional(Type.String()), item_ids: Type.Optional(Type.Array(Type.Union([Type.String(), Type.Number()]))),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 50 })),
    }),
    async execute(_id, p) {
      const ids = p.item_ids?.map(String);
      const products = ids?.length ? (await catalog()).filter(row => ids.includes(row.itemId)).slice(0,50)
        : p.keyword?.trim() ? await searchProducts(p.keyword, p.limit ?? 12, ctx) : [];
      return { content: [{ type: "text", text: products.length ? JSON.stringify(products) : "目录无匹配商品。可上传商品图或配置 PRODUCT_CATALOG_FILE。" }],
        details: { kind: "products", keyword: p.keyword ?? "", products } };
    },
  });
}
