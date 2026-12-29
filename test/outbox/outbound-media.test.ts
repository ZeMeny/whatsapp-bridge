import { lstat, mkdir, symlink, writeFile, readFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import { isPathMedia } from "../../src/sessions/client.js";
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

  it("AC14 forwards reply_to on a path-based media send", async () => {
    const { bridge, client, clock } = await start();
    client.injectInbound({
      id: "MSG1",
      chatId: CHAT,
      timestamp: "2026-11-23T07:00:00.000Z",
      fromMe: false,
      kind: "message",
      text: "earlier",
    });
    await upload(bridge, jpegBytes(), "&reply_to=MSG1&filename=photo.jpg");
    await sendNow(clock);
    expect(client.sent[0]?.replyToId).toBe("MSG1");
    expect(client.sent[0]?.quote?.text).toBe("earlier");
    const media = client.sent[0]?.media;
    expect(media && isPathMedia(media)).toBe(true);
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
    const stored = bridge.history({ chatId: CHAT, limit: 10 })[0];
    expect(stored?.media?.caption).toBe("voice caption");
    expect(stored?.text).toBe("voice caption");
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

  it("AC17 keeps staged files across rate limits retries and restarts", async () => {
    const limited = await start();
    const first = await upload(limited.bridge, pdfBytes());
    await sendNow(limited.clock);
    const second = await upload(limited.bridge, pdfBytes());
    expect(await exists(join(limited.dir, "media", "outbound", first.id))).toBe(false);
    expect(await exists(join(limited.dir, "media", "outbound", second.id))).toBe(true);
    limited.clock.advance(5_000);
    await settle();
    expect(limited.client.sent.length).toBe(2);
    await limited.bridge.close();

    const retrying = await start();
    retrying.client.failSend(() => new Error("temporary"));
    const retryUpload = await upload(retrying.bridge, pdfBytes());
    await sendNow(retrying.clock);
    expect(retrying.bridge.listOutbox()[0]?.status).toBe("retrying");
    expect(await exists(join(retrying.dir, "media", "outbound", retryUpload.id))).toBe(true);
    retrying.client.failSend(() => undefined);
    retrying.clock.advance(1);
    retrying.client.emitFrame();
    retrying.clock.advance(5_000);
    await settle();
    retrying.client.emitFrame();
    await settle();
    expect(retrying.bridge.listOutbox()[0]?.status).toBe("sent");
    expect(retrying.client.sent).toHaveLength(1);
    const retried = retrying.client.sent[0]?.media;
    expect(retried && isPathMedia(retried) ? retried.path : "").toBe(
      join(retrying.dir, "media", "outbound", retryUpload.id),
    );
    expect(await exists(join(retrying.dir, "media", "outbound", retryUpload.id))).toBe(false);
    await retrying.bridge.close();

    const held = await startHeld();
    const heldUpload = await upload(held.bridge, pdfBytes());
    expect(held.bridge.listOutbox()[0]?.status).toBe("held_shabbat");
    await held.bridge.close();
    expect(await exists(join(held.dir, "media", "outbound", heldUpload.id))).toBe(true);
    const restarted = await restart(held.dir, fridayClock());
    expect(await exists(join(held.dir, "media", "outbound", heldUpload.id))).toBe(true);
    await restarted.bridge.close();
  });

  it("AC17 deletes the staged file on sent and does not keep it for unconfirmed", async () => {
    const { bridge, client, clock, dir } = await start();
    const uploaded = await upload(bridge, pdfBytes());
    await sendNow(clock);
    const staged = join(dir, "media", "outbound", uploaded.id);
    expect(await exists(staged)).toBe(false);
    const waId = client.sent[0]?.messageId ?? "";
    client.emitStatusError(waId);
    client.ackError(waId, 479);
    await settle();
    expect(bridge.listOutbox()[0]?.status).toBe("unconfirmed");
    expect(await exists(staged)).toBe(false);
    await bridge.close();
    const again = await restart(dir, mondayClock());
    expect(await exists(staged)).toBe(false);
    await again.bridge.close();
  });

  it("AC18 deletes staged files on sent failed and cancelled", async () => {
    const sent = await start();
    const sentUpload = await upload(sent.bridge, pdfBytes());
    await sendNow(sent.clock);
    expect(await exists(join(sent.dir, "media", "outbound", sentUpload.id))).toBe(false);
    await sent.bridge.close();

    const cancelled = await startHeld();
    const cancelUpload = await upload(cancelled.bridge, pdfBytes());
    const cancelPath = join(cancelled.dir, "media", "outbound", cancelUpload.id);
    expect(await exists(cancelPath)).toBe(true);
    const deleted = await fetch(`${cancelled.bridge.baseUrl()}/v1/outbox/${cancelUpload.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(deleted.status).toBe(200);
    expect(await exists(cancelPath)).toBe(false);
    await cancelled.bridge.close();

    const failed = await start();
    const failUpload = await upload(failed.bridge, pdfBytes());
    await sendNow(failed.clock);
    const waId = failed.client.sent[0]?.messageId ?? "";
    failed.client.ackError(waId, 463);
    await settle();
    expect(failed.bridge.listOutbox()[0]?.status).toBe("failed");
    expect(await exists(join(failed.dir, "media", "outbound", failUpload.id))).toBe(false);
    await failed.bridge.close();

    const interrupted = await start({ hold: true });
    const heldSend = await upload(interrupted.bridge, pdfBytes());
    await sendNow(interrupted.clock);
    expect(interrupted.bridge.listOutbox()[0]?.status).toBe("sending");
    const interruptedPath = join(interrupted.dir, "media", "outbound", heldSend.id);
    expect(await exists(interruptedPath)).toBe(true);
    await interrupted.bridge.close();
    const recovered = await restart(interrupted.dir, mondayClock());
    expect(recovered.bridge.listOutbox()[0]?.status).toBe("failed");
    expect(await exists(interruptedPath)).toBe(false);
    await recovered.bridge.close();
  });
});

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function startHeld(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  dir: string;
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: true });
  const clock = fridayClock();
  const client = new FakeWhatsAppClient();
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

async function restart(
  dir: string,
  clock: ManualClock,
): Promise<{ bridge: Bridge; client: FakeWhatsAppClient }> {
  const client = new FakeWhatsAppClient();
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async () => ({ status: 200 }),
    logger: { info() {} },
  });
  return { bridge, client };
}
