import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateWAMessage } from "baileys";
import { afterEach, describe, expect, it } from "vitest";
import {
  baileysQuotedMessage,
  toBaileysContent,
  type AdapterSendInput,
} from "../../src/sessions/baileys.js";
import { cleanupDirs, tempDir } from "../helpers.js";

afterEach(cleanupDirs);

async function staged(name: string): Promise<string> {
  const dir = await tempDir();
  const path = join(dir, name);
  await writeFile(path, "payload");
  return path;
}

describe("Baileys outbound media content", () => {
  it("AC14 builds streamed Baileys content for every kind", async () => {
    const path = await staged("ob-media");
    const mentions = ["111@s.whatsapp.net"];
    const image = toBaileysContent({
      chatId: "chat@s.whatsapp.net",
      mentions,
      media: {
        kind: "image",
        mimetype: "image/jpeg",
        path,
        size: 7,
        caption: "cap",
      },
    });
    expect(image).toMatchObject({
      image: { url: path },
      mimetype: "image/jpeg",
      caption: "cap",
      mentions,
    });

    const video = toBaileysContent({
      chatId: "chat@s.whatsapp.net",
      mentions,
      media: { kind: "video", mimetype: "video/mp4", path, size: 7, caption: "clip" },
    });
    expect(video).toMatchObject({ video: { url: path }, caption: "clip", mentions });

    const document = toBaileysContent({
      chatId: "chat@s.whatsapp.net",
      mentions,
      media: {
        kind: "document",
        mimetype: "application/pdf",
        path,
        size: 7,
        filename: "note.pdf",
        caption: "doc",
      },
    });
    expect(document).toMatchObject({
      document: { url: path },
      fileName: "note.pdf",
      caption: "doc",
      mimetype: "application/pdf",
    });
    const generated = await generateWAMessage("chat@s.whatsapp.net", document, {
      userJid: "972500000000@s.whatsapp.net",
      upload: async () => ({ mediaUrl: "https://example.invalid/media", directPath: "/media" }),
    });
    const mentioned =
      generated.message?.documentMessage?.contextInfo?.mentionedJid ??
      generated.message?.documentWithCaptionMessage?.message?.documentMessage?.contextInfo
        ?.mentionedJid;
    expect(mentioned).toEqual(mentions);

    const quoted: AdapterSendInput = {
      chatId: "chat@s.whatsapp.net",
      replyToId: "MSG1",
      quote: { text: "earlier", fromMe: false, participant: "111@s.whatsapp.net" },
      media: { kind: "image", mimetype: "image/png", path, size: 7 },
    };
    expect(toBaileysContent(quoted)).toMatchObject({ image: { url: path } });
    expect(baileysQuotedMessage(quoted)).toMatchObject({
      key: { remoteJid: "chat@s.whatsapp.net", id: "MSG1" },
      message: { conversation: "earlier" },
    });
  });

  it("AC15 builds audio content without caption or voice note", async () => {
    const path = await staged("ob-audio");
    const content = toBaileysContent({
      chatId: "chat@s.whatsapp.net",
      text: "ignored caption",
      media: {
        kind: "audio",
        mimetype: "audio/ogg",
        path,
        size: 7,
        caption: "ignored caption",
      },
    });
    expect(content).toMatchObject({ audio: { url: path }, mimetype: "audio/ogg" });
    expect(content).not.toHaveProperty("caption");
    expect(content).not.toHaveProperty("ptt");
  });
});
