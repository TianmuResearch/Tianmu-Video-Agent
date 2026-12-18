import { copyFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

/** Resolve an optional backend mount mapping. Only copy files inside the configured directory. */
export async function copySharedOutput(remotePath: unknown, destination: string): Promise<boolean> {
  const remoteRoot = process.env.TIANMU_REMOTE_MEDIA_ROOT;
  const localRoot = process.env.TIANMU_LOCAL_MEDIA_ROOT;
  if (!localRoot || !remoteRoot || typeof remotePath !== "string" || !isAbsolute(remotePath)) return false;
  const inside = (path: string) => path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
  const suffix = relative(remoteRoot, remotePath);
  if (!suffix || !inside(suffix)) return false;
  const root = await realpath(localRoot);
  const source = await realpath(resolve(root, suffix)).catch(() => undefined);
  if (!source || !inside(relative(root, source))) return false;
  await copyFile(source, destination);
  return true;
}
