import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensurePrivateFile } from "../permissions.js";

/** Save downloaded bytes under the media directory and return the absolute path. */
export async function saveMediaFile(
  mediaDir: string,
  chatId: string,
  messageId: string,
  data: Uint8Array,
  filename?: string,
): Promise<string> {
  const chatDir = join(mediaDir, chatId.replace(/[^a-zA-Z0-9._-]/g, "_"));
  await mkdir(chatDir, { recursive: true, mode: 0o700 });
  const safeName = (filename ?? "file").replace(/[^a-zA-Z0-9._-]/g, "_");
  const path = join(chatDir, `${messageId}-${safeName}`);
  await writeFile(path, data, { mode: 0o600 });
  await ensurePrivateFile(path);
  return path;
}
