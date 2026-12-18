import { mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { REPO_ROOT } from "../../src/paths.js";
import { runCmd } from "../../src/media.js";
import { executeWorkflow, type WorkflowSpec } from "../../src/workflow/engine.js";

const root = join(REPO_ROOT, "outputs");
await mkdir(root, { recursive: true });
const mediaDir = await mkdtemp(join(root, "lamp-"));
for (const [i, zoom] of ["1+0.001*on", "1.25", "1.2-0.001*on"].entries()) {
  const filter = "scale=720:900,zoompan=z='" + zoom + "':x='iw/2-iw/zoom/2':y='ih/2-ih/zoom/2':d=96:s=360x450:fps=24,pad=360:640:0:95";
  await runCmd("ffmpeg", ["-i", join(REPO_ROOT, "examples/desk-lamp.png"), "-vf", filter,
    "-frames:v", "96", "-pix_fmt", "yuv420p", "-c:v", "libx264", join(mediaDir, "shot-" + i + ".mp4")], 60000);
}
const spec: WorkflowSpec = {
  nodes: [{ id: "film", type: "assemble", params: {
    shots: [0, 1, 2].map(i => ({ video: "/media/shot-" + i + ".mp4" })),
    bgm: "skill:custom-fruit-hook-workflow/bgm/fruit-hook-bgm.m4a", bgm_volume: 0.2,
  } }],
  output: { width: 360, height: 640, fps: 24 },
};
const result = await executeWorkflow(spec, {}, { mediaDir });
console.log(join(mediaDir, result.fileName));
