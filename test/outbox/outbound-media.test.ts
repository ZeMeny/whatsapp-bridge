import { mkdir, symlink, writeFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { isPathMedia } from "../../src/sessions/client.js";
import {
  cleanupDirs,
  fetchFeed,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";
import { jpegBytes, oggOpusBytes, pdfBytes } from "../media/fixtures.js";

const CHAT = "972501234567@s.whatsapp.net";
const TOKEN = "test-token";

afterEach(cleanupDirs);

async function start(options?: {
  sendTimeoutMs?: number;
  mediaSendTimeoutMs?: number;
  hold?: boolean;
}): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  dir: string;
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, {
    shabbat: false,
    sendTimeoutMs: options?.sendTimeoutMs,
    mediaSendTimeoutMs: options?.mediaSendTimeoutMs,
  });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  if (options?.hold) client.holdSends();
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async () => ({ status: 200 }),
    logger: { info() {} },
  });
  return { bridge, client, clock, dir };
}

async function upload(
  bridge: Bridge,
  body: Buffer,
  query = "",
): Promise<{ id: string; status: string; media: Record<string, unknown> }> {
  const response = await fetch(
    `${bridge.baseUrl()}/v1/send-file?chat=${encodeURIComponent(CHAT)}${query}`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/octet-stream" },
      body,
    },
  );
  expect(response.status).toBe(202);
  return (await response.json()) as { id: string; status: string; media: Record<string, unknown> };
}

async function sendNow(clock: ManualClock): Promise<void> {
  clock.advance(0);
  await settle();
}

describe("outbox media sending", () => {
  it("AC8 fails media rows outside the staging directory without reading them", async () => {
    const { bridge, client, clock, dir } = await start();
    const outside = join(dir, "secret.bin");
    await writeFile(outside, "do-not-read");
    const nestedDir = join(dir, "media", "outbound", "nested");
    await mkdir(join(dir, "media", "outbound"), { recursive: true });
    await mkdir(nestedDir, { recursive: true });
    const nested = join(nestedDir, "ob-nested");
    await writeFile(nested, pdfBytes());
    const part = join(dir, "media", "outbound", "ob-part.part");
    await writeFile(part, pdfBytes());
    const link = join(dir, "media", "outbound", "ob-link");
    await symlink(outside, link);

    const cases = [outside, join(dir, "media", "outbound", "..", "secret.bin"), nested, part, link];
    for (const mediaPath of cases) {
      const result = bridge.enqueue({
        chatId: CHAT,
        mediaPath,
        mediaJson: { kind: "document", mimetype: "application/pdf", size: 4 },
      });
      expect("id" in result).toBe(true);
    }
    await sendNow(clock);
    for (let i = 0; i < cases.length; i += 1) {
      clock.advance(5_000);
      await settle();
    }
    const failed = bridge.listOutbox("failed");
    expect(failed).toHaveLength(cases.length);
    expect(failed.every((row) => row.error === "media path not allowed")).toBe(true);
    expect(client.sent).toEqual([]);
    expect(await readFile(outside, "utf8")).toBe("do-not-read");
    await bridge.close();
  });

  it("AC13 stores and sends the sanitized filename", async () => {
    const { bridge, client, clock } = await start();
    const uploaded = await upload(
      bridge,
      pdfBytes(),
      `&filename=${encodeURIComponent("../../etc/passwd")}`,
    );
    expect(uploaded.media.filename).toBe("passwd");
    await sendNow(clock);
    const media = client.sent[0]?.media;
    expect(media && isPathMedia(media) ? media.filename : undefined).toBe("passwd");
    await bridge.close();
  });

  it("AC14 passes the staged path to the transport", async () => {
    const { bridge, client, clock, dir } = await start();
    const uploaded = await upload(bridge, jpegBytes(), "&filename=photo.jpg&caption=hello");
    await sendNow(clock);
    const media = client.sent[0]?.media;
    expect(media).toBeDefined();
    expect(media && "data" in media).toBe(false);
    expect(media && isPathMedia(media) ? media.path : "").toBe(
      join(dir, "media", "outbound", uploaded.id),
    );
    expect(media?.kind).toBe("image");
    expect(media?.caption).toBe("hello");
    await bridge.close();
  });

  it("AC15 stores an audio caption without sending it", async () => {
    const { bridge, client, clock } = await start();
    await upload(bridge, oggOpusBytes(), `&caption=${encodeURIComponent("voice caption")}`);
    await sendNow(clock);
    const sent = client.sent[0];
    expect(sent?.media?.kind).toBe("audio");
    expect(sent?.media?.caption).toBeUndefined();
    expect(bridge.listOutbox()[0]?.text).toBe("voice caption");
    await bridge.close();
  });

  it("fails a row whose staged file is missing or unreadable without retrying", async () => {
    const { bridge, client, clock, dir } = await start({ hold: true });
    const uploaded = await upload(bridge, pdfBytes());
    await unlink(join(dir, "media", "outbound", uploaded.id));
    await sendNow(clock);
    const row = bridge.listOutbox()[0];
    expect(row?.status).toBe("failed");
    expect(row?.error).toBe("media file missing");
    expect(client.calls).toEqual([]);
    await bridge.close();
  });

  it("AC21 uses separate send timeouts for media and text", async () => {
    const defaults = await start({ hold: true });
    defaults.bridge.enqueue({ chatId: CHAT, text: "text" });
    await sendNow(defaults.clock);
    defaults.clock.advance(30_000);
    await settle();
    expect(defaults.bridge.listOutbox()[0]?.status).toBe("sending");
    defaults.clock.advance(3 * 60 * 1000);
    await settle();
    expect(defaults.bridge.listOutbox()[0]?.status).toBe("failed");
    await defaults.bridge.close();

    const mediaDefault = await start({ hold: true });
    await upload(mediaDefault.bridge, pdfBytes());
    await sendNow(mediaDefault.clock);
    mediaDefault.clock.advance(30_000);
    await settle();
    expect(mediaDefault.bridge.listOutbox()[0]?.status).toBe("sending");
    mediaDefault.clock.advance(3 * 60 * 1000);
    await settle();
    expect(mediaDefault.bridge.listOutbox()[0]?.status).toBe("sending");
    mediaDefault.clock.advance(90_000);
    await settle();
    mediaDefault.clock.advance(3 * 60 * 1000);
    await settle();
    expect(mediaDefault.bridge.listOutbox()[0]?.status).toBe("failed");
    await mediaDefault.bridge.close();

    const custom = await start({ hold: true, sendTimeoutMs: 5_000, mediaSendTimeoutMs: 8_000 });
    await upload(custom.bridge, pdfBytes());
    await sendNow(custom.clock);
    custom.clock.advance(5_000);
    await settle();
    expect(custom.bridge.listOutbox()[0]?.status).toBe("sending");
    custom.clock.advance(3_000);
    await settle();
    custom.clock.advance(3 * 60 * 1000);
    await settle();
    expect(custom.bridge.listOutbox()[0]?.status).toBe("failed");
    await custom.bridge.close();
  });

  it("AC22 returns sent file metadata from message history", async () => {
    const { bridge, client, clock } = await start();
    const uploaded = await upload(
      bridge,
      pdfBytes(),
      `&filename=note.pdf&caption=${encodeURIComponent("cover")}`,
    );
    await sendNow(clock);
    const waId = client.sent[0]?.messageId ?? "";
    expect(waId).not.toBe("");
    const history = await fetch(
      `${bridge.baseUrl()}/v1/messages?chat=${encodeURIComponent(CHAT)}`,
      { headers: { authorization: `Bearer ${TOKEN}` } },
    );
    const payload = (await history.json()) as {
      messages: { id: string; media?: Record<string, unknown>; text?: string }[];
    };
    const stored = payload.messages.find((message) => message.id === waId);
    expect(stored?.media).toMatchObject({
      kind: "document",
      mimetype: "application/pdf",
      sizeBytes: pdfBytes().length,
      filename: "note.pdf",
      caption: "cover",
    });
    expect(stored?.text).toBe("cover");
    expect(uploaded.id).toBeTruthy();

    const echoBridge = await start({ hold: true });
    const held = await upload(echoBridge.bridge, pdfBytes(), "&filename=echo.pdf");
    await sendNow(echoBridge.clock);
    const heldId = echoBridge.client.calls[0]?.messageId ?? "";
    echoBridge.client.injectInbound({
      id: heldId,
      chatId: CHAT,
      timestamp: new Date(echoBridge.clock.now()).toISOString(),
      fromMe: true,
      kind: "message",
    });
    echoBridge.client.releaseSend();
    await settle();
    const echoed = echoBridge.bridge
      .history({ chatId: CHAT, limit: 10 })
      .find((row) => row.id === heldId);
    expect(echoed?.media).toMatchObject({
      kind: "document",
      filename: "echo.pdf",
      sizeBytes: pdfBytes().length,
    });
    expect(held.id).toBeTruthy();
    await echoBridge.bridge.close();
    await bridge.close();
  });
});
