import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { deriveV2Name } from "../../src/media/inbound-files.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  inbound,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

afterEach(cleanupDirs);

const CHAT = "111@s.whatsapp.net";

async function start() {
  const dir = await tempDir();
  await writeBridgeFiles(dir);
  const client = new FakeWhatsAppClient();
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock: mondayClock(),
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async () => ({ status: 200 }),
    logger: { info() {} },
  });
  return { bridge, client, dir };
}

async function receive(
  client: FakeWhatsAppClient,
  id: string,
  kind: "image" | "audio" | "video" | "document" | "sticker",
  bytes: Buffer,
  extra?: { viewOnce?: boolean; filename?: string; mimetype?: string },
) {
  const mimetype =
    extra?.mimetype ??
    (kind === "image"
      ? "image/jpeg"
      : kind === "audio"
        ? "audio/ogg"
        : kind === "video"
          ? "video/mp4"
          : kind === "sticker"
            ? "image/webp"
            : "application/pdf");
  client.stageMedia({
    chatId: CHAT,
    messageId: id,
    media: { kind, mimetype, data: bytes, filename: extra?.filename },
  });
  client.injectInbound(
    inbound({
      id,
      chatId: CHAT,
      text: undefined,
      sender: { id: CHAT },
      media: {
        kind,
        mimetype,
        sizeBytes: bytes.length,
        filename: extra?.filename,
        viewOnce: extra?.viewOnce ?? false,
      },
    }),
  );
  await settle();
}

describe("media content API", () => {
  it("AC1 streams every supported media kind with safe headers", async () => {
    const { bridge, client } = await start();
    for (const kind of ["image", "audio", "video", "document", "sticker"] as const) {
      const bytes = Buffer.from(`bytes-${kind}`);
      await receive(client, kind, kind, bytes);
      const response = await fetch(
        `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=${kind}`,
        { headers: { authorization: "Bearer test-token" } },
      );
      expect(response.status).toBe(200);
      expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
      expect(response.headers.get("content-length")).toBe(String(bytes.length));
      expect(response.headers.get("content-disposition")).toContain("attachment");
      expect(response.headers.get("x-media-kind")).toBe(kind);
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    await bridge.close();
  });

  it("AC2 serves the same file through the account alias", async () => {
    const { bridge, client } = await start();
    const bytes = Buffer.from("alias");
    await receive(client, "alias", "document", bytes);
    const response = await fetch(
      `${bridge.baseUrl()}/v1/main/media/content?chat=${encodeURIComponent(CHAT)}&id=alias`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    await bridge.close();
  });

  it("AC3 authenticates before lookup or file access", async () => {
    const { bridge, client } = await start();
    await receive(client, "auth", "document", Buffer.from("secret-bytes"));
    const missing = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=auth`,
    );
    expect(missing.status).toBe(401);
    const wrong = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=bad&id=../x&token=test-token`,
      { headers: { authorization: "Bearer wrong-token" } },
    );
    expect(wrong.status).toBe(403);
    const queryToken = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=auth&token=test-token`,
    );
    expect(queryToken.status).toBe(401);
    expect(client.inboundStreamCalls).toBe(0);
    await bridge.close();
  });

  it("AC4 rejects invalid and path-supplying query parameters", async () => {
    const { bridge, client } = await start();
    await receive(client, "ok", "document", Buffer.from("ok"));
    const cases = [
      `${bridge.baseUrl()}/v1/media/content?id=ok`,
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=`,
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=ok&id=ok`,
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=ok&extra=1`,
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=ok&allow_view_once=2`,
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=%ZZ`,
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=ok/../x`,
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=ok&path=/tmp/x`,
    ];
    for (const url of cases) {
      const response = await fetch(url, { headers: { authorization: "Bearer test-token" } });
      expect(response.status).toBe(400);
    }
    expect(client.inboundStreamCalls).toBe(0);
    await bridge.close();
  });

  it("AC5 returns 404 for missing mismatched and unsupported messages", async () => {
    const { bridge, client } = await start();
    client.injectInbound(inbound({ id: "text", chatId: CHAT }));
    await settle();
    const missing = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=nope`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(missing.status).toBe(404);
    const text = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=text`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(text.status).toBe(404);
    await bridge.close();
  });

  it("AC6 serves a valid cache while WhatsApp is disconnected", async () => {
    const { bridge, client } = await start();
    const bytes = Buffer.from("cached-api");
    await receive(client, "cache", "document", bytes);
    const first = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=cache`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    await client.disconnect();
    const second = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=cache`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(second.status).toBe(200);
    expect(Buffer.from(await second.arrayBuffer()).equals(bytes)).toBe(true);
    await bridge.close();
  });

  it("AC10 refuses view-once media without approval", async () => {
    const { bridge, client } = await start();
    await receive(client, "vo", "image", Buffer.from("view"), { viewOnce: true });
    const response = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=vo`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "view_once" });
    expect(client.inboundStreamCalls).toBe(0);
    await bridge.close();
  });

  it("AC17 preserves shared downloads and closes disconnected responses", async () => {
    const { bridge, client, dir } = await start();
    const bytes = Buffer.from("shared-disconnect");
    await receive(client, "share", "document", bytes);
    client.holdInboundStreams();
    const abort = new AbortController();
    const first = fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=share`,
      { headers: { authorization: "Bearer test-token" }, signal: abort.signal },
    );
    const second = fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=share`,
      { headers: { authorization: "Bearer test-token" } },
    );
    await waitFor(() => client.inboundStreamCalls === 1);
    abort.abort();
    await first.catch(() => undefined);
    client.releaseInboundStreams();
    const kept = await second;
    expect(kept.status).toBe(200);
    expect(Buffer.from(await kept.arrayBuffer()).equals(bytes)).toBe(true);
    const cached = join(dir, "media", "111_s.whatsapp.net", deriveV2Name("main", CHAT, "share"));
    expect((await lstat(cached)).isFile()).toBe(true);
    const again = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=share`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(again.status).toBe(200);
    expect(Buffer.from(await again.arrayBuffer()).equals(bytes)).toBe(true);
    expect(client.inboundStreamCalls).toBe(1);
    await bridge.close();
  });

  it("AC17 caches an ordinary file after a single client disconnects mid-download", async () => {
    const { bridge, client, dir } = await start();
    const bytes = Buffer.from("single-disconnect");
    await receive(client, "solo", "document", bytes);
    client.holdInboundStreams();
    const abort = new AbortController();
    const pending = fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=solo`,
      { headers: { authorization: "Bearer test-token" }, signal: abort.signal },
    );
    await waitFor(() => client.inboundStreamCalls === 1);
    abort.abort();
    await pending.catch(() => undefined);
    client.releaseInboundStreams();
    const cached = join(dir, "media", "111_s.whatsapp.net", deriveV2Name("main", CHAT, "solo"));
    await waitForFile(cached);
    const again = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=solo`,
      { headers: { authorization: "Bearer test-token" } },
    );
    expect(again.status).toBe(200);
    expect(Buffer.from(await again.arrayBuffer()).equals(bytes)).toBe(true);
    expect(client.inboundStreamCalls).toBe(1);
    await bridge.close();
  });

  it("AC18 ignores range headers and returns the full file", async () => {
    const { bridge, client } = await start();
    const bytes = Buffer.from("full-file");
    await receive(client, "range", "document", bytes);
    const response = await fetch(
      `${bridge.baseUrl()}/v1/media/content?chat=${encodeURIComponent(CHAT)}&id=range`,
      { headers: { authorization: "Bearer test-token", range: "bytes=0-1" } },
    );
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
    await bridge.close();
  });

  it("AC26 legacy endpoint shares the cache and always refuses restricted media", async () => {
    const { bridge, client } = await start();
    const bytes = Buffer.from("legacy");
    await receive(client, "leg", "document", bytes);
    const first = await fetch(`${bridge.baseUrl()}/v1/media/download`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: CHAT, id: "leg" }),
    });
    expect(first.status).toBe(200);
    const saved = (await first.json()) as { path: string };
    expect(saved.path).toBeTruthy();
    await receive(client, "legvo", "image", Buffer.from("x"), { viewOnce: true });
    const denied = await fetch(`${bridge.baseUrl()}/v1/media/download?allow_view_once=1`, {
      method: "POST",
      headers: { authorization: "Bearer test-token", "content-type": "application/json" },
      body: JSON.stringify({ chat: CHAT, id: "legvo", allow_view_once: "1" }),
    });
    expect(denied.status).toBe(403);
    await bridge.close();
  });
});

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("condition not reached");
}

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    try {
      if ((await lstat(path)).isFile()) return;
    } catch {
      // The shared download may still be publishing the cache file.
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("cache file not written");
}
