import { createReadStream, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import {
  loadConfig,
  loadSecrets,
  resolveApiToken,
  type AppConfig,
  type Secrets,
} from "../config/load.js";
import { DEFAULT_MAX_OUTBOUND_BYTES, isOutboundKind } from "../media/outbound.js";
import { downloadMediaCli } from "./media-download.js";

interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

const defaultIo: Io = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

/** Thin CLI over the localhost API. Returns a process exit code. */
export async function runCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  io: Io = defaultIo,
): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "help" || command === "--help") {
    io.stdout(`${usage()}\n`);
    return command ? 0 : 1;
  }
  const flags = parseFlags(rest);
  if (command === "media") {
    if (rest[0] !== "download") {
      io.stderr("usage: wab media download --chat CHAT --id ID\n");
      return 1;
    }
  }
  const dataDir = env.WAB_DATA_DIR;
  if (!dataDir) {
    io.stderr("WAB_DATA_DIR is required\n");
    return 1;
  }
  const base = env.WAB_API ?? "http://127.0.0.1:8787";
  let config: AppConfig;
  try {
    config = loadConfig(dataDir);
  } catch {
    io.stderr("Cannot read config.yaml\n");
    return 1;
  }
  let secrets: Secrets;
  try {
    const secretsPath = join(dataDir, "secrets.json");
    if ((statSync(secretsPath).mode & 0o777) !== 0o600) {
      io.stderr("secrets.json must be mode 600\n");
      return 1;
    }
    secrets = loadSecrets(dataDir);
  } catch {
    io.stderr("Cannot read secrets.json\n");
    return 1;
  }
  let token: string;
  try {
    token = resolveApiToken(config, secrets);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Cannot read secrets.json";
    io.stderr(`${message}\n`);
    return 1;
  }
  try {
    return await dispatch(command, flags, base, token, io, config, env, dataDir);
  } catch (error) {
    io.stderr(`${error instanceof Error ? error.message : "request failed"}\n`);
    return 1;
  }
}

async function dispatch(
  command: string,
  flags: Map<string, string[]>,
  base: string,
  token: string,
  io: Io,
  config: AppConfig,
  env: NodeJS.ProcessEnv,
  dataDir: string,
): Promise<number> {
  if (command === "status") return print(io, await api(base, token, "GET", "/v1/accounts"));
  if (command === "chats") {
    const q = flags.get("q")?.[0] ?? "";
    return print(io, await api(base, token, "GET", `/v1/chats?q=${encodeURIComponent(q)}`));
  }
  if (command === "history") {
    const chat = required(flags, "chat");
    const limit = flags.get("limit")?.[0] ?? "30";
    const since = flags.get("since")?.[0];
    const query = new URLSearchParams({ chat, limit });
    if (since) query.set("since", since);
    return print(io, await api(base, token, "GET", `/v1/messages?${query}`));
  }
  if (command === "send") {
    if (flags.has("file")) return sendFile(flags, base, token, io, config, env);
    if (fileOnlyFlag(flags)) {
      io.stderr("file flags require --file\n");
      return 1;
    }
    const body: Record<string, unknown> = {
      chat: required(flags, "chat"),
      text: flags.get("text")?.[0],
      reply_to: flags.get("reply-to")?.[0],
      mentions: flags.get("mention"),
      no_hold: flags.has("no-hold"),
    };
    const response = await api(base, token, "POST", "/v1/send", body);
    print(io, response);
    return response.status === 202 ? 0 : 1;
  }
  if (command === "polls") {
    const chat = flags.get("chat")?.[0];
    const id = flags.get("id")?.[0];
    const since = flags.get("since")?.[0];
    const query = new URLSearchParams();
    if (chat) query.set("chat", chat);
    if (since && !id) query.set("since", since);
    const suffix = query.size > 0 ? "?" + query.toString() : "";
    const path = id ? "/v1/polls/" + encodeURIComponent(id) + suffix : "/v1/polls" + suffix;
    return print(io, await api(base, token, "GET", path));
  }
  if (command === "outbox") {
    const cancel = flags.get("cancel")?.[0];
    if (cancel)
      return print(
        io,
        await api(base, token, "DELETE", `/v1/outbox/${encodeURIComponent(cancel)}`),
      );
    const status = flags.get("status")?.[0];
    const query = status ? `?status=${encodeURIComponent(status)}` : "";
    return print(io, await api(base, token, "GET", `/v1/outbox${query}`));
  }
  if (command === "media") {
    return downloadMediaCli({ flags, base, token, dataDir, env, io });
  }
  if (command === "qr") return print(io, await api(base, token, "GET", "/v1/qr"));
  if (command === "pair") {
    const response = await api(base, token, "POST", "/v1/pair");
    print(io, response);
    return response.status === 200 ? 0 : 1;
  }
  if (command === "relink") {
    if (!flags.has("confirm")) {
      io.stderr("wab relink requires --confirm\n");
      return 1;
    }
    return print(io, await api(base, token, "POST", "/v1/relink", { confirm: true }));
  }
  io.stderr(`Unknown command ${command}\n`);
  return 1;
}

async function api(
  base: string,
  token: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

function print(io: Io, response: { status: number; body: unknown }): number {
  const text =
    typeof response.body === "string" ? response.body : JSON.stringify(response.body, null, 2);
  if (response.status >= 400) {
    io.stderr(`${text}\n`);
    return 1;
  }
  io.stdout(`${text}\n`);
  return 0;
}

function required(flags: Map<string, string[]>, name: string): string {
  const value = flags.get(name)?.[0];
  if (!value) throw new Error(`Missing --${name}`);
  return value;
}

function parseFlags(args: readonly string[]): Map<string, string[]> {
  const flags = new Map<string, string[]>();
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token || token === "download") continue;
    if (!token.startsWith("--")) continue;
    const name = token.slice(2);
    if (
      name === "confirm" ||
      name === "no-hold" ||
      name === "remote" ||
      name === "allow-view-once"
    ) {
      flags.set(name, ["true"]);
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${name}`);
    index += 1;
    const list = flags.get(name) ?? [];
    list.push(value);
    flags.set(name, list);
  }
  return flags;
}

const FILE_ONLY_FLAGS = ["as", "filename", "mime", "caption"];
const DEFAULT_UPLOAD_TIMEOUT_MS = 300_000;

function fileOnlyFlag(flags: Map<string, string[]>): boolean {
  return FILE_ONLY_FLAGS.some((name) => flags.has(name));
}

async function sendFile(
  flags: Map<string, string[]>,
  base: string,
  token: string,
  io: Io,
  config: AppConfig,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const chat = required(flags, "chat");
  const file = flags.get("file")?.[0];
  if (!file) {
    io.stderr("Missing --file\n");
    return 1;
  }
  const text = flags.get("text")?.[0];
  const captionFlag = flags.get("caption")?.[0];
  if (text !== undefined && captionFlag !== undefined && text !== captionFlag) {
    io.stderr("--text and --caption must match\n");
    return 1;
  }
  const as = flags.get("as")?.[0];
  if (as !== undefined && !isOutboundKind(as)) {
    io.stderr("invalid --as\n");
    return 1;
  }
  let info;
  try {
    info = statSync(file);
  } catch {
    io.stderr("file not found\n");
    return 1;
  }
  if (!info.isFile()) {
    io.stderr("not a regular file\n");
    return 1;
  }
  if (info.size === 0) {
    io.stderr("empty file\n");
    return 1;
  }
  const maxBytes = config.media.max_outbound_bytes ?? DEFAULT_MAX_OUTBOUND_BYTES;
  if (info.size > maxBytes) {
    io.stderr("file too large\n");
    return 1;
  }
  const timeoutMs = uploadTimeout(env.WAB_UPLOAD_TIMEOUT_MS);
  if (timeoutMs === undefined) {
    io.stderr("invalid WAB_UPLOAD_TIMEOUT_MS\n");
    return 1;
  }

  const query = new URLSearchParams();
  query.set("chat", chat);
  const caption = captionFlag ?? text;
  if (caption !== undefined) query.set("caption", caption);
  query.set("filename", flags.get("filename")?.[0] ?? basename(file));
  if (as !== undefined) query.set("as", as);
  const mime = flags.get("mime")?.[0];
  if (mime !== undefined) query.set("mime", mime);
  const replyTo = flags.get("reply-to")?.[0];
  if (replyTo !== undefined) query.set("reply_to", replyTo);
  for (const mention of flags.get("mention") ?? []) query.append("mention", mention);
  if (flags.has("no-hold")) query.set("no_hold", "true");

  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  const stream = createReadStream(file);
  try {
    const response = await fetch(`${base}/v1/send-file?${query}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "content-length": String(info.size),
      },
      body: Readable.toWeb(stream) as ReadableStream,
      duplex: "half",
      signal: abort.signal,
    } as RequestInit);
    const textBody = await response.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(textBody) as unknown;
    } catch {
      parsed = textBody;
    }
    print(io, { status: response.status, body: parsed });
    return response.status === 202 ? 0 : 1;
  } catch (error) {
    const aborted = abort.signal.aborted || (error instanceof Error && error.name === "AbortError");
    io.stderr(
      aborted ? "upload timeout; check wab outbox before retrying\n" : `${safeError(error)}\n`,
    );
    return 1;
  } finally {
    clearTimeout(timer);
    stream.destroy();
  }
}

function uploadTimeout(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === "") return DEFAULT_UPLOAD_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "request failed";
  let out = "";
  for (const char of message) {
    const code = char.codePointAt(0) ?? 0;
    if (code >= 32 && code !== 127) out += char;
  }
  return out === "" ? "request failed" : out;
}

function usage(): string {
  return [
    "wab status",
    "wab chats --q TEXT",
    "wab history --chat CHAT --limit N",
    "wab send --chat CHAT --text TEXT [--reply-to ID] [--mention JID] [--no-hold]",
    "wab send --chat CHAT --file PATH [--text CAPTION | --caption CAPTION] [--as document|image|video|audio] [--filename NAME] [--mime TYPE] [--reply-to ID] [--mention JID] [--no-hold]",
    "wab outbox [--status STATUS] [--cancel ID]",
    "wab polls [--chat CHAT] [--id POLL_ID] [--since ISO]",
    "wab media download --chat CHAT --id ID [--out PATH|DIR] [--remote] [--allow-view-once]",
    "wab qr",
    "wab pair",
    "wab relink --confirm",
  ].join("\n");
}

// Allow `node dist/cli/wab.js` once the project is built. Tests call runCli directly.
const entry = process.argv[1];
if (entry && entry.endsWith(`${join("cli", "wab.js")}`) && statSync(entry).isFile()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
