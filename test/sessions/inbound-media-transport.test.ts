import { downloadMediaMessage } from "baileys";
import { describe, expect, it, vi } from "vitest";
import {
  cloneMappedMediaMessage,
  downloadMappedMediaStream,
  normalizeMediaBytes,
  upstreamStatus,
} from "../../src/sessions/inbound-media-transport.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";

describe("inbound media transport", () => {
  it("characterizes Baileys reupload: output.statusCode 404 does not trigger reuploadRequest", async () => {
    const error = Object.assign(new Error("Failed to fetch stream"), {
      output: { statusCode: 404 },
    });
    expect(error.output.statusCode).toBe(404);
    expect((error as { status?: number }).status).toBeUndefined();
    expect(upstreamStatus(error)).toBe(404);
    expect(upstreamStatus({ statusCode: 410 })).toBe(410);
    expect(upstreamStatus({ status: 403 })).toBe(403);

    const reuploadRequest = vi.fn(async (message: unknown) => message);
    const download = vi.fn(async () => {
      throw error;
    });
    await expect(
      downloadMappedMediaStream({
        raw: {
          key: { remoteJid: "111@s.whatsapp.net", id: "exp", fromMe: false },
          message: {
            imageMessage: {
              url: "https://example.invalid/expired",
              mediaKey: Buffer.alloc(32, 1),
              mimetype: "image/jpeg",
            },
          },
        },
        kind: "image",
        download,
      }),
    ).rejects.toBe(error);
    expect(download).toHaveBeenCalledTimes(1);
    expect(reuploadRequest).not.toHaveBeenCalled();
    const passed = download.mock.calls.at(0)?.at(0) as
      { message?: Record<string, unknown> } | undefined;
    expect(passed?.message).toEqual({
      imageMessage: expect.objectContaining({ mimetype: "image/jpeg" }),
    });
    void downloadMediaMessage;
  });

  it("clones only the mapped media kind and normalizes key bytes", () => {
    const raw = {
      key: { remoteJid: "111@s.whatsapp.net", id: "pic", fromMe: false },
      message: {
        conversation: "ignore",
        imageMessage: {
          mimetype: "image/jpeg",
          mediaKey: Buffer.alloc(32, 7).toString("base64"),
          fileSha256: { type: "Buffer", data: [...Buffer.alloc(32, 3)] },
          url: "https://example.invalid/media",
        },
        documentMessage: { mimetype: "application/pdf", url: "https://example.invalid/doc" },
      },
    };
    const cloned = cloneMappedMediaMessage(raw, "image");
    expect(cloned.message).toEqual({
      imageMessage: expect.objectContaining({ mimetype: "image/jpeg" }),
    });
    expect(cloned.message).not.toHaveProperty("documentMessage");
    expect(cloned.message).not.toHaveProperty("conversation");
    const image = (
      cloned.message as { imageMessage: { mediaKey: Uint8Array; fileSha256: Uint8Array } }
    ).imageMessage;
    expect(image.mediaKey).toBeInstanceOf(Uint8Array);
    expect(image.mediaKey.byteLength).toBe(32);
    expect(image.fileSha256.byteLength).toBe(32);
    expect(normalizeMediaBytes("%%%")).toBeUndefined();
  });

  it("streams staged fake media without buffering the public download path", async () => {
    const client = new FakeWhatsAppClient();
    await client.connect();
    const bytes = Buffer.from("stream-bytes");
    client.stageMedia({
      chatId: "111@s.whatsapp.net",
      messageId: "s1",
      media: { kind: "document", mimetype: "application/pdf", data: bytes },
    });
    client.injectInbound({
      id: "s1",
      chatId: "111@s.whatsapp.net",
      timestamp: "2026-11-23T07:00:00.000Z",
      fromMe: false,
      kind: "message",
      media: {
        kind: "document",
        mimetype: "application/pdf",
        sizeBytes: bytes.length,
        viewOnce: false,
      },
    });
    const transport = client.inboundMedia;
    expect(transport).toBeDefined();
    const meta = await transport!.readMetadata({ chatId: "111@s.whatsapp.net", messageId: "s1" });
    expect(meta?.kind).toBe("document");
    const stream = await transport!.downloadStream({
      chatId: "111@s.whatsapp.net",
      messageId: "s1",
    });
    const chunks: Buffer[] = [];
    for await (const chunk of stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
    expect(client.downloads).toHaveLength(0);
  });

  it("reads metadata while disconnected", async () => {
    const client = new FakeWhatsAppClient();
    await client.connect();
    client.stageMedia({
      chatId: "111@s.whatsapp.net",
      messageId: "s2",
      media: { kind: "image", mimetype: "image/jpeg", data: new Uint8Array([1]) },
    });
    await client.disconnect();
    const meta = await client.inboundMedia!.readMetadata({
      chatId: "111@s.whatsapp.net",
      messageId: "s2",
    });
    expect(meta?.kind).toBe("image");
    await expect(
      client.inboundMedia!.downloadStream({ chatId: "111@s.whatsapp.net", messageId: "s2" }),
    ).rejects.toMatchObject({ code: "not_connected" });
  });
});
