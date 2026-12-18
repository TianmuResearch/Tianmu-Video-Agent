/**
 * 连通性测试：直接调 OpenRouter 视频接口生成一小段视频并下载。
 * 会消耗 OpenRouter 额度，默认用最短/最低配置。
 *
 *   npm -w server run test:video -- "a red balloon floating over a quiet lake, gentle wind sound"
 */
import "../../src/env.js";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { downloadTo, pollVideo, submitVideo } from "../../src/openrouter.js";

async function main() {
  const prompt =
    process.argv.slice(2).join(" ") ||
    "A ginger cat on a windowsill watching rain at dusk, gentle rain sounds and soft piano.";

  const mediaDir = resolve(process.cwd(), process.env.MEDIA_DIR ?? "../media");
  mkdirSync(mediaDir, { recursive: true });

  console.log("提交任务:", prompt);
  const job = await submitVideo({
    model: process.env.VIDEO_MODEL ?? "bytedance/seedance-2.0-fast",
    prompt,
    duration: 4,
    resolution: "480p",
    aspect_ratio: "16:9",
    generate_audio: true,
  });
  console.log("jobId:", job.id, "status:", job.status);

  const done = await pollVideo(job, {
    onProgress: ({ status, percent }) =>
      console.log(`  ...${status}${percent != null ? " " + percent + "%" : ""}`),
  });
  console.log("完成, 视频地址:", done.videoUrl);

  const out = resolve(mediaDir, `test-${job.id || Date.now()}.mp4`);
  await downloadTo(done.videoUrl!, out);
  console.log("已下载:", out);
}

main().catch((err) => {
  console.error("测试失败:", err?.message ?? err);
  process.exit(1);
});
