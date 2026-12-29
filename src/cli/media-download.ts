import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, unlink, link } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { sanitizeInboundFilename } from "../media/inbound-names.js";

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_TIMER = 2_147_483_647;

export interface DownloadIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export async function downloadMediaCli(options: {
  flags: Map<string, string[]>;
  base: string;
  token: string;
  dataDir: string;
  env: NodeJS.ProcessEnv;
  io: DownloadIo;
  cwd?: string;
}): Promise<number> {
  const remote = options.flags.has("remote");
  const allow = options.flags.has("allow-view-once");
  const out = options.flags.get("out")?.[0];
  if (remote && (out !== undefined || allow)) {
    options.io.stderr("conflicting options\n");
    return 1;
  }
  const chat = options.flags.get("chat")?.[0];
  const id = options.flags.get("id")?.[0];
  if (!chat || !id) {
    options.io.stderr("Missing --chat or --id\n");
    return 1;
  }
  const timeout = parseTimeout(options.env.WAB_DOWNLOAD_TIMEOUT_MS);
  if (timeout === undefined) {
    options.io.stderr("invalid WAB_DOWNLOAD_TIMEOUT_MS\n");
    return 1;
  }
  if (remote) {
    return remoteDownload(options, chat, id, timeout);
  }
  return localDownload(options, chat, id, timeout, allow, out);
}

function parseTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined) return DEFAULT_TIMEOUT_MS;
  if (!/^[1-9][0-9]*$/.test(raw)) return undefined;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed > MAX_TIMER) return undefined;
  return parsed;
}

async function remoteDownload(
  options: {
    base: string;
    token: string;
    io: DownloadIo;
  },
  chat: string,
  id: string,
  timeout: number,
): Promise<number> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  try {
    const response = await fetch(`${options.base}/v1/media/download`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ chat, id }),
      redirect: "error",
      signal: abort.signal,
    });
    const body = (await response.json()) as { path?: string };
    if (response.status !== 200 || !body.path) {
      options.io.stderr("download failed\n");
      return 1;
    }
    options.io.stdout(`${JSON.stringify({ path: body.path }, null, 2)}\n`);
    return 0;
  } catch {
    options.io.stderr("download failed\n");
    return 1;
  } finally {
    clearTimeout(timer);
  }
}

async function localDownload(
  options: {
    base: string;
    token: string;
    dataDir: string;
    io: DownloadIo;
    cwd?: string;
  },
  chat: string,
  id: string,
  timeout: number,
  allow: boolean,
  out: string | undefined,
): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const defaultDir = join(options.dataDir, "downloads");
  if (out === undefined) {
    await cleanDefaultDownloads(defaultDir, options.io);
  }
  const destination = await resolveDestination(out, defaultDir, cwd);
  if (!destination.ok) {
    options.io.stderr(`${destination.error}\n`);
    return 1;
  }
  const query = new URLSearchParams({ chat, id });
  if (allow) query.set("allow_view_once", "1");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeout);
  let temp: string | undefined;
  const onSignal = (): void => {
    abort.abort();
    if (temp) {
      void unlink(temp).catch(() => undefined);
    }
    process.exitCode = 1;
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const response = await fetch(`${options.base}/v1/media/content?${query}`, {
      headers: {
        authorization: `Bearer ${options.token}`,
        "accept-encoding": "identity",
      },
      redirect: "error",
      signal: abort.signal,
    });
    if (!response.ok) {
      options.io.stderr("download failed\n");
      return 1;
    }
    const lengthHeader = response.headers.get("content-length");
    const length = lengthHeader ? Number(lengthHeader) : NaN;
    if (!Number.isInteger(length) || length < 0) {
      options.io.stderr("download failed\n");
      return 1;
    }
    const filename = filenameFromDisposition(response.headers.get("content-disposition")) ?? "file";
    const directory = destination.directory;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    temp = join(directory, `.wab-download-${process.pid}-${Date.now()}.part`);
    const handle = await open(
      temp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    let written = 0;
    try {
      if (!response.body) throw new Error("empty");
      for await (const chunk of response.body) {
        const buffer = Buffer.from(chunk);
        written += buffer.length;
        if (written > length) throw new Error("oversized");
        await handle.write(buffer);
      }
    } finally {
      await handle.close();
    }
    if (written !== length) throw new Error("truncated");
    let finalPath = destination.file ?? join(directory, await nextFreeName(directory, filename));
    if (destination.file) {
      try {
        await lstat(finalPath);
        throw new Error("exists");
      } catch (error) {
        if (!(typeof error === "object" && error && "code" in error && error.code === "ENOENT")) {
          throw error;
        }
      }
      await link(temp, finalPath);
    } else {
      for (let attempt = 0; attempt < 1000; attempt += 1) {
        try {
          await link(temp, finalPath);
          break;
        } catch (error) {
          if (!(typeof error === "object" && error && "code" in error && error.code === "EEXIST")) {
            throw error;
          }
          finalPath = join(directory, numberedName(filename, attempt + 1));
          if (attempt === 999) throw error;
        }
      }
    }
    await unlink(temp);
    temp = undefined;
    const kind = response.headers.get("x-media-kind") ?? "document";
    options.io.stdout(
      `${JSON.stringify(
        {
          path: finalPath,
          mimetype: response.headers.get("content-type"),
          size_bytes: written,
          filename: basename(finalPath),
          kind,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  } catch {
    if (temp) {
      try {
        await unlink(temp);
      } catch {
        // Already gone.
      }
    }
    options.io.stderr("download failed\n");
    return 1;
  } finally {
    clearTimeout(timer);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

async function resolveDestination(
  out: string | undefined,
  defaultDir: string,
  cwd: string,
): Promise<{ ok: true; directory: string; file?: string } | { ok: false; error: string }> {
  if (out === undefined) {
    try {
      const info = await lstat(defaultDir);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        return { ok: false, error: "unsafe downloads directory" };
      }
    } catch {
      await mkdir(defaultDir, { recursive: true, mode: 0o700 });
    }
    return { ok: true, directory: defaultDir };
  }
  const resolved = resolve(cwd, out);
  if (out.endsWith("/") || out.endsWith("\\")) {
    await mkdir(resolved, { recursive: true, mode: 0o700 });
    return { ok: true, directory: resolved };
  }
  try {
    const info = await lstat(resolved);
    if (info.isDirectory()) return { ok: true, directory: resolved };
    return { ok: false, error: "destination exists" };
  } catch {
    const parent = dirname(resolved);
    try {
      const info = await lstat(parent);
      if (!info.isDirectory()) return { ok: false, error: "destination parent missing" };
    } catch {
      return { ok: false, error: "destination parent missing" };
    }
    return { ok: true, directory: parent, file: resolved };
  }
}

async function nextFreeName(directory: string, filename: string): Promise<string> {
  for (let index = 0; index < 1000; index += 1) {
    const name = numberedName(filename, index);
    try {
      await lstat(join(directory, name));
    } catch {
      return name;
    }
  }
  return numberedName(filename, Date.now());
}

function numberedName(filename: string, index: number): string {
  const sanitized = sanitizeInboundFilename(filename) ?? "file";
  if (index === 0) return sanitized;
  const dot = sanitized.lastIndexOf(".");
  const stem = dot > 0 ? sanitized.slice(0, dot) : sanitized;
  const ext = dot > 0 ? sanitized.slice(dot) : "";
  return `${stem} (${index})${ext}`;
}

function filenameFromDisposition(header: string | null): string | undefined {
  if (!header) return undefined;
  const star = header.match(/filename\*=UTF-8''([^;]+)/i);
  if (star?.[1]) {
    try {
      return sanitizeInboundFilename(decodeURIComponent(star[1]));
    } catch {
      return undefined;
    }
  }
  const plain = header.match(/filename="([^"]*)"/i);
  return sanitizeInboundFilename(plain?.[1]);
}

async function cleanDefaultDownloads(directory: string, io: DownloadIo): Promise<void> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch {
    return;
  }
  const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
  for (const name of names) {
    const path = join(directory, name);
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) continue;
      if (info.mtimeMs < cutoff) await unlink(path);
    } catch {
      io.stderr("cleanup warning\n");
    }
  }
}
