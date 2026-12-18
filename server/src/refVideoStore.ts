/**
 * 待拆解的上传参考视频（视频文件路径），由 analyze_video 工具消费。
 * 叶子模块：index.ts（上传时写入）与 analyze_video 工具（读取）共享，避免循环依赖。
 */
export interface PendingRefVideo {
  videoPath: string;
}

export const pendingRefVideo = new Map<string, PendingRefVideo>();
