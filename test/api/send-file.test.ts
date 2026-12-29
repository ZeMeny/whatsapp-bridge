import { lstat, readdir, readFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  fridayClock,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";
import { jpegBytes, pdfBytes } from "../media/fixtures.js";

const CHAT = "972501234567@s.whatsapp.net";
const TOKEN = "test-token";

afterEach(cleanupDirs);

interface Started {
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  dir: string;
  logs: Record<string, unknown>[];
}

async function start(options?: {
  clock?: ManualClock;
  shabbat?: boolean;
  maxOutboundBytes?: number;
}): Promise<Started> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, {
    shabbat: options?.shabbat ?? false,
    maxOutboundBytes: options?.maxOutboundBytes,
  });
  const clock = options?.clock ?? mondayClock();
  const client = new FakeWhatsAppClient();
  const logs: Record<string, unknown>[] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async () => ({ status: 200 }),
    logger: {
      info(obj) {
        logs.push(obj);
      },
      warn(obj) {
        logs.push(obj);
      },
    },
  });
  return { bridge, client, clock, dir, logs };
}

function outboundDir(dir: string): string {
  return join(dir, "media", "outbound");
}

async function listOutbound(dir: string): Promise<string[]> {
  try {
    return (await readdir(outboundDir(dir))).sort();
  } catch {
    return [];
  }
}

async function upload(
  bridge: Bridge,
  query: string,
  body: Buffer,
  options?: { token?: string | null; path?: string; contentType?: string },
): Promise<Response> {
  const headers: Record<string, string> = {
    "content-type": options?.contentType ?? "application/octet-stream",
  };
  if (options?.token !== null) headers.authorization = `Bearer ${options?.token ?? TOKEN}`;
  return fetch(`${bridge.baseUrl()}${options?.path ?? "/v1/send-file"}?${query}`, {
    method: "POST",
    headers,
    body,
  });
}

describe("POST /v1/send-file", () => {
  it("AC1 stages an authenticated PDF and enqueues one row", async () => {
    const { bridge, dir } = await start();
    const bytes = pdfBytes();
    const response = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, bytes);
    expect(response.status).toBe(202);
    const payload = (await response.json()) as {
      id: string;
      status: string;
      media: { kind: string; mimetype: string; size: number; filename?: string };
    };
    expect(payload.status === "queued" || payload.status === "held_shabbat").toBe(true);
    expect(payload.media).toMatchObject({
      kind: "document",
      mimetype: "application/pdf",
      size: bytes.length,
    });
    const staged = join(outboundDir(dir), payload.id);
    expect(await readFile(staged)).toEqual(bytes);
    expect((await lstat(staged)).mode & 0o777).toBe(0o600);
    expect((await lstat(outboundDir(dir))).mode & 0o777).toBe(0o700);
    const rows = bridge.listOutbox();
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe(payload.id);
    expect(rows[0]?.mediaPath).toBe(staged);
    await bridge.close();
  });

  it("AC2 stages a file through the account alias", async () => {
    const { bridge, dir } = await start();
    const bytes = pdfBytes();
    const aliased = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, bytes, {
      path: "/v1/main/send-file",
    });
    expect(aliased.status).toBe(202);
    const foreign = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, bytes, {
      path: "/v1/other/send-file",
    });
    expect(foreign.status).toBe(404);
    expect(bridge.listOutbox()).toHaveLength(1);
    expect((await listOutbound(dir)).length).toBe(1);
    await bridge.close();
  });

  it("AC3 rejects missing and wrong tokens without writing a file", async () => {
    const { bridge, dir } = await start();
    const missing = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, pdfBytes(), {
      token: null,
    });
    const wrong = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, pdfBytes(), {
      token: "nope",
    });
    expect(missing.status).toBe(401);
    expect(wrong.status).toBe(403);
    expect(await listOutbound(dir)).toEqual([]);
    expect(bridge.listOutbox()).toEqual([]);
    await bridge.close();
  });

  it("AC4 rejects oversized uploads by content length and while streaming", async () => {
    const { bridge, dir } = await start({ maxOutboundBytes: 16 });
    const url = new URL(`${bridge.baseUrl()}/v1/send-file?chat=${encodeURIComponent(CHAT)}`);
    const byLength = await rawPost(url, Buffer.alloc(17, 1), { "content-length": "17" });
    expect(byLength.status).toBe(413);
    expect(byLength.body).toMatchObject({ error: "file too large", max_bytes: 16 });

    const streamed = await rawChunkedPost(url, Buffer.alloc(17, 2));
    expect(streamed.status).toBe(413);
    expect(streamed.body).toMatchObject({ error: "file too large", max_bytes: 16 });
    expect(await listOutbound(dir)).toEqual([]);
    expect(bridge.listOutbox()).toEqual([]);

    const exact = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, Buffer.alloc(16, 3));
    expect(exact.status).toBe(202);
    expect(await listOutbound(dir)).toHaveLength(1);
    expect(bridge.listOutbox()).toHaveLength(1);
    await bridge.close();
  });

  it("AC5 rejects an empty file", async () => {
    const { bridge, dir } = await start();
    const response = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, Buffer.alloc(0));
    expect(response.status).toBe(400);
    expect(bridge.listOutbox()).toEqual([]);
    expect(await listOutbound(dir)).toEqual([]);
    await bridge.close();
  });

  it("AC6 deletes the partial file when the client disconnects", async () => {
    const { bridge, dir } = await start();
    const url = new URL(`${bridge.baseUrl()}/v1/send-file?chat=${encodeURIComponent(CHAT)}`);
    await abortMidUpload(url, dir);
    await poll(async () => (await listOutbound(dir)).length === 0);
    expect(bridge.listOutbox()).toEqual([]);
    await bridge.close();
  });

  it("AC7 rejects media_path on text send and keeps text sending", async () => {
    const { bridge } = await start();
    const rejected = await fetch(`${bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ chat: CHAT, text: "hello", media_path: "/tmp/secret" }),
    });
    expect(rejected.status).toBe(400);
    expect(await rejected.json()).toEqual({
      error: "media_path not supported; use /v1/send-file",
    });
    const nullPath = await fetch(`${bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ chat: CHAT, text: "hello", media_path: null }),
    });
    expect(nullPath.status).toBe(400);
    expect(bridge.listOutbox()).toEqual([]);

    const text = await fetch(`${bridge.baseUrl()}/v1/send`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ chat: CHAT, text: "hello" }),
    });
    expect(text.status).toBe(202);
    expect(bridge.listOutbox()).toHaveLength(1);
    await bridge.close();
  });

  it("AC9 stores detected media for an uploaded JPEG", async () => {
    const { bridge } = await start();
    const response = await upload(
      bridge,
      `chat=${encodeURIComponent(CHAT)}&filename=${encodeURIComponent("photo.txt")}`,
      jpegBytes(),
    );
    expect(response.status).toBe(202);
    const payload = (await response.json()) as { media: { kind: string; mimetype: string } };
    expect(payload.media).toMatchObject({ kind: "image", mimetype: "image/jpeg" });
    await bridge.close();
  });

  it("AC11 honors as=document for a JPEG and rejects an invalid as", async () => {
    const { bridge } = await start();
    const forced = await upload(
      bridge,
      `chat=${encodeURIComponent(CHAT)}&as=document&filename=photo.jpg`,
      jpegBytes(),
    );
    expect(forced.status).toBe(202);
    expect(((await forced.json()) as { media: { kind: string } }).media.kind).toBe("document");
    const invalid = await upload(
      bridge,
      `chat=${encodeURIComponent(CHAT)}&as=sticker`,
      jpegBytes(),
    );
    expect(invalid.status).toBe(400);
    await bridge.close();
  });

  it("AC12 preserves Hebrew and other Unicode query metadata", async () => {
    const { bridge } = await start();
    const caption = "שלום עולם + tea & cake 🎉";
    const filename = "דוח סופי.pdf";
    const mentionA = "111@s.whatsapp.net";
    const mentionB = "222@s.whatsapp.net";
    const query = new URLSearchParams();
    query.set("chat", CHAT);
    query.set("caption", caption);
    query.set("filename", filename);
    query.append("mention", mentionA);
    query.append("mention", mentionB);
    query.set("reply_to", "MSG1");
    const response = await upload(bridge, query.toString(), pdfBytes());
    expect(response.status).toBe(202);
    const row = bridge.listOutbox()[0];
    expect(row?.text).toBe(caption);
    expect(row?.mediaJson?.filename).toBe(filename);
    expect(row?.mentions).toEqual([mentionA, mentionB]);
    expect(row?.replyTo).toBe("MSG1");
    await bridge.close();
  });

  it("AC16 holds a file during the quiet window and refuses no_hold", async () => {
    const { bridge, client, clock, dir } = await start({ clock: fridayClock(), shabbat: true });
    const held = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, pdfBytes());
    expect(held.status).toBe(202);
    const payload = (await held.json()) as { id: string; status: string };
    expect(payload.status).toBe("held_shabbat");
    expect(await readFile(join(outboundDir(dir), payload.id))).toEqual(pdfBytes());

    const refused = await upload(
      bridge,
      `chat=${encodeURIComponent(CHAT)}&no_hold=true`,
      pdfBytes(),
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "shabbat" });
    expect(await listOutbound(dir)).toEqual([payload.id]);

    const havdalah = Date.parse("2026-11-21T17:17:00+02:00");
    clock.advance(havdalah - clock.now() + 1_000);
    await settle();
    expect(client.sent.length).toBeGreaterThan(0);
    await bridge.close();
  });

  it("rejects invalid metadata before reading the body and cleans up after an insert failure", async () => {
    const { bridge, dir } = await start();
    const missingChat = await upload(bridge, "as=document", pdfBytes());
    expect(missingChat.status).toBe(400);
    const badMime = await upload(
      bridge,
      `chat=${encodeURIComponent(CHAT)}&mime=not-a-mime`,
      pdfBytes(),
    );
    expect(badMime.status).toBe(400);
    const badType = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, pdfBytes(), {
      contentType: "application/json",
    });
    expect(badType.status).toBe(400);
    const duplicate = await upload(
      bridge,
      `chat=${encodeURIComponent(CHAT)}&chat=${encodeURIComponent(CHAT)}`,
      pdfBytes(),
    );
    expect(duplicate.status).toBe(400);
    const mediaPath = await upload(
      bridge,
      `chat=${encodeURIComponent(CHAT)}&media_path=/tmp/x`,
      pdfBytes(),
    );
    expect(mediaPath.status).toBe(400);
    expect(await listOutbound(dir)).toEqual([]);
    expect(bridge.listOutbox()).toEqual([]);
    await bridge.close();
  });

  it("returns 500 and deletes the staged file when the outbox insert fails", async () => {
    const { bridge, dir } = await start();
    const { BridgeDb } = await import("../../src/storage/db.js");
    const { vi } = await import("vitest");
    const spy = vi.spyOn(BridgeDb.prototype, "insertOutbox").mockImplementation(() => {
      throw new Error("insert failed");
    });
    try {
      const response = await upload(bridge, `chat=${encodeURIComponent(CHAT)}`, pdfBytes());
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ error: "request failed" });
      expect(await listOutbound(dir)).toEqual([]);
      expect(bridge.listOutbox()).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    await bridge.close();
  });

  it("does not log captions filenames contents or chat ids", async () => {
    const { bridge, clock, logs, dir } = await start();
    const caption = "DISTINCTIVE_CAPTION_ZX";
    const filename = "DISTINCTIVE_FILE_ZX.pdf";
    const content = Buffer.concat([pdfBytes(), Buffer.from("DISTINCTIVE_CONTENT_ZX")]);
    const ok = await upload(
      bridge,
      `chat=${encodeURIComponent(CHAT)}&caption=${encodeURIComponent(caption)}&filename=${encodeURIComponent(filename)}`,
      content,
    );
    expect(ok.status).toBe(202);
    clock.advance(0);
    await settle();
    await upload(bridge, `chat=${encodeURIComponent(CHAT)}&as=sticker`, content);
    const uploaded = (await ok.json()) as { id: string };
    const { unlink } = await import("node:fs/promises");
    const held = await start({ shabbat: true, clock: fridayClock() });
    const heldRes = await upload(
      held.bridge,
      `chat=${encodeURIComponent(CHAT)}&caption=${encodeURIComponent(caption)}&filename=${encodeURIComponent(filename)}`,
      content,
    );
    const heldId = ((await heldRes.json()) as { id: string }).id;
    await unlink(join(outboundDir(held.dir), heldId)).catch(() => undefined);
    const blob = JSON.stringify([...logs, ...held.logs]);
    expect(blob).not.toContain(caption);
    expect(blob).not.toContain(filename);
    expect(blob).not.toContain("DISTINCTIVE_CONTENT_ZX");
    expect(blob).not.toContain(CHAT);
    expect(uploaded.id).toBeTruthy();
    expect(dir).toBeTruthy();
    await held.bridge.close();
    await bridge.close();
  });
});

function rawPost(
  url: URL,
  body: Buffer,
  extra: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/octet-stream",
          ...extra,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

function rawChunkedPost(url: URL, body: Buffer): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/octet-stream",
          "transfer-encoding": "chunked",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk as Buffer));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : undefined });
        });
      },
    );
    req.on("error", reject);
    req.write(body.subarray(0, 8));
    req.write(body.subarray(8));
    req.end();
  });
}

async function abortMidUpload(url: URL, dir: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = http.request({
      hostname: url.hostname,
      port: url.port,
      path: `${url.pathname}${url.search}`,
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/octet-stream",
        "content-length": "100000",
      },
    });
    req.on("error", () => resolve());
    req.write(Buffer.alloc(1024, 7));
    void poll(async () => (await listOutbound(dir)).some((name) => name.endsWith(".part")))
      .then(() => {
        req.destroy();
        resolve();
      })
      .catch(reject);
  });
}

async function poll(check: () => Promise<boolean>, tries = 50): Promise<void> {
  for (let i = 0; i < tries; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition not met");
}
