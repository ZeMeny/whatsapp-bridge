import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Delete downloaded media files older than `retentionDays`.
 * Message text is not touched. The database keeps text forever.
 */
export async function deleteExpiredMedia(
  mediaDir: string,
  nowMs: number,
  retentionDays: number,
): Promise<string[]> {
  const cutoff = nowMs - retentionDays * DAY_MS;
  const deleted: string[] = [];
  await walk(mediaDir, async (file) => {
    const info = await stat(file);
    if (!info.isFile()) return;
    if (info.mtimeMs >= cutoff) return;
    await rm(file, { force: true });
    deleted.push(file);
  });
  return deleted;
}

async function walk(directory: string, visit: (file: string) => Promise<void>): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walk(path, visit);
    else if (entry.isFile()) await visit(path);
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
