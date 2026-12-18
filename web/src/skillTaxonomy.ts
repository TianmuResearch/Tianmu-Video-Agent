/**
 * 技能四维标签体系（与后端 skillhub.ts 的 TAG_DIMS 对齐）。
 * 前端用它渲染「做同款」筛选树与 Hub 标签编辑器。
 *
 * 词表半受控：这里是推荐值（供下拉/分组展示），技能实际标签可含表外新增值——
 * 筛选树对表外值兜底到「其他」组，不丢失。
 */
import type { SkillTags } from "./api";

/** 四个维度（key 对应 SkillTags，label 是四字中文名） */
export const DIMS: { key: keyof SkillTags; label: string }[] = [
  { key: "category", label: "适用品类" },
  { key: "genre", label: "内容体裁" },
  { key: "angle", label: "卖点角度" },
  { key: "av", label: "视听语言" },
];

/** 前三维的推荐值（平铺） */
export const DIM_VALUES: Record<"category" | "genre" | "angle", string[]> = {
  category: ["服饰", "女装", "男装", "内衣家居服", "童装", "鞋靴箱包", "美妆个护", "食品生鲜", "家居家纺", "数码3C", "母婴亲子", "运动户外", "珠宝配饰", "日用百货"],
  genre: ["口播种草", "剧情演绎", "穿搭展示", "好物展示", "开箱测评", "生活记录", "教程干货", "街拍纪实"],
  angle: ["痛点唤起", "反差冲突", "权威背书", "低价机制", "从众爆款", "情绪价值", "审美种草", "视觉冲击", "场景代入", "身份认同"],
};

/** 视听语言（av）按行业要素分 7 组，供筛选树折叠展示 */
export const AV_GROUPS: { group: string; values: string[] }[] = [
  { group: "镜头", values: ["微距特写", "一镜到底", "固定机位", "俯拍视角", "第一视角"] },
  { group: "构图", values: ["中心构图", "框架构图"] },
  { group: "光影色彩", values: ["暖调柔光", "低饱和", "色彩呼应"] },
  { group: "剪辑", values: ["卡点硬切", "换装转场", "瞬间变脸", "遮挡转场", "闪白硬切"] },
  { group: "声音", values: ["卡点BGM", "真人口播", "无口播", "音效点缀"] },
  { group: "场面调度", values: ["一人分饰", "定点换姿", "定格"] },
  { group: "字幕包装", values: ["大字视觉锤", "标题条"] },
];

/** av 值 → 所属组名（用于把技能的平铺 av 值归到 7 组；表外值归「其他」） */
const AV_VALUE_GROUP = new Map<string, string>();
for (const g of AV_GROUPS) for (const v of g.values) AV_VALUE_GROUP.set(v, g.group);
export function avGroupOf(value: string): string {
  return AV_VALUE_GROUP.get(value) ?? "其他";
}

/** 按 7 组（+其他）把一批 av 值分桶，保留组顺序，空组丢弃 */
export function groupAvValues(values: Iterable<string>): { group: string; values: string[] }[] {
  const all = new Set(values);
  const out: { group: string; values: string[] }[] = [];
  for (const g of AV_GROUPS) {
    const hit = g.values.filter((v) => all.has(v));
    if (hit.length) out.push({ group: g.group, values: hit });
  }
  const known = new Set(AV_GROUPS.flatMap((g) => g.values));
  const others = [...all].filter((v) => !known.has(v));
  if (others.length) out.push({ group: "其他", values: others });
  return out;
}
