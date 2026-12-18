import type { AssetKind } from "../providers/types.js";

/** 三类生成工具统一的 details 结构，供 SSE 映射与前端渲染。 */
export interface AssetDetails {
  kind: AssetKind;
  status: "submitting" | "generating" | "downloading" | "done" | "error";
  percent?: number;
  localUrl?: string;
  sourceUrl?: string;
  prompt?: string;
  params?: Record<string, unknown>;
  provider?: string;
  usedFirstFrame?: boolean;
  /** 音频时长（秒），generate_audio 用 */
  durationSec?: number;
  /** 音频时间戳/对齐信息（词级/段级），供音驱视频对齐 */
  timestamps?: unknown;
  message?: string;
  /** execute_workflow：DAG 骨架（一次性，含依赖 + 该节点入参），供前端预铺节点清单/画依赖图/预览输入 */
  wfInit?: { nodes: { id: string; type: string; deps: string[]; input?: Record<string, unknown> }[] };
  /** execute_workflow：单节点状态变更（running/done/failed，done 带产物地址） */
  wfNode?: {
    id: string;
    type: string;
    status: "running" | "done" | "failed";
    message?: string;
    outputUrl?: string;
    outputKind?: "image" | "audio" | "video";
  };
  /** pick_script：本次命中的剧本，供前端渲染「已匹配剧本」回执卡 */
  script?: {
    name: string;
    title: string;
    /** false = 候选都不贴切，已回落通用范式 */
    matched: boolean;
    reason: string;
    category?: string[];
    duration?: number;
    beats?: { at: string; name: string; span: number }[];
    confidence?: "high" | "medium" | "low";
    /** matched=false 时模型判断出的类目，用于缺口报表 */
    categoryHint?: string;
  };
}
