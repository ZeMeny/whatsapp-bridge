import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { ensurePrivateDir } from "./permissions.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_DAYS = 14;

/**
 * JSON logs. Callers pass ids and statuses only.
 * Message text, webhook URLs, and secrets are not log fields.
 */
export async function createBridgeLogger(logDir: string, nowMs = Date.now()): Promise<pino.Logger> {
  await ensurePrivateDir(logDir);
  await deleteOldLogs(logDir, nowMs);
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const file = join(logDir, `bridge-${day}.log`);
  return pino(
    { level: "info", base: undefined, timestamp: pino.stdTimeFunctions.isoTime },
    pino.destination({ dest: file, sync: true, append: true }),
  );
}

export async function deleteOldLogs(logDir: string, nowMs: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(logDir);
  } catch {
    return;
  }
  await mkdir(logDir, { recursive: true });
  for (const name of names) {
    if (!name.startsWith("bridge-") || !name.endsWith(".log")) continue;
    const path = join(logDir, name);
    const info = await stat(path);
    if (nowMs - info.mtimeMs > KEEP_DAYS * DAY_MS) await rm(path, { force: true });
  }
}
