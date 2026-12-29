import { mkdir, symlink, writeFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  InboundFileError,
  deriveChatDir,
  deriveLegacyName,
  deriveV2Name,
  openCachedFile,
  publishDownload,
  stageDownload,
} from "../../src/media/inbound-files.js";
import {
  contentDisposition,
  responseFilename,
  sanitizeInboundFilename,
} from "../../src/media/inbound-names.js";
import { saveMediaFile } from "../../src/media/files.js";
import { cleanupDirs, tempDir } from "../helpers.js";
import {
  concatChunks,
  sha256Bytes,
  streamFromChunks,
  syntheticChunks,
} from "./inbound-fixtures.js";

afterEach(cleanupDirs);

const ACCOUNT = "main";
const CHAT = "111@s.whatsapp.net";
const ID = "MSG1";

describe("inbound files", () => {
  it("AC8 derives legacy paths without using stored absolute paths", async () => {
    const dir = await tempDir();
    const mediaDir = join(dir, "media");
    const bytes = Buffer.from("legacy-bytes");
    const saved = await saveMediaFile(mediaDir, CHAT, ID, bytes, "note.pdf");
    expect(saved.startsWith(mediaDir)).toBe(true);
    const derived = deriveLegacyName(ID, "note.pdf");
    expect(derived).toBe(`${ID}-note.pdf`);
    expect(derived).not.toContain("/previous/host");
    const v2 = deriveV2Name(ACCOUNT, CHAT, ID);
    expect(v2.startsWith("v2-")).toBe(true);
    expect(v2.endsWith(".media")).toBe(true);
    expect(deriveV2Name(ACCOUNT, CHAT, ID)).toBe(v2);
    expect(deriveV2Name(ACCOUNT, "other@s.whatsapp.net", ID)).not.toBe(v2);
  });

  it("AC9 refuses unsafe directories symlinks and outbound files", async () => {
    expect(() => deriveChatDir(".")).toThrow(InboundFileError);
    expect(() => deriveChatDir("..")).toThrow(InboundFileError);
    expect(() => deriveChatDir("outbound")).toThrow(InboundFileError);

    const dir = await tempDir();
    const mediaDir = join(dir, "media");
    await mkdir(mediaDir, { recursive: true, mode: 0o700 });
    const outside = join(dir, "outside");
    await mkdir(outside, { mode: 0o700 });
    await writeFile(join(outside, "secret"), "nope", { mode: 0o600 });
    await symlink(outside, join(mediaDir, deriveChatDir(CHAT)));
    await expect(openCachedFile(mediaDir, CHAT, "v2-dead.media")).rejects.toMatchObject({
      status: 403,
      code: "unsafe_path",
    });

    const chatDir = join(mediaDir, "safechat");
    await mkdir(chatDir, { mode: 0o700 });
    await writeFile(join(chatDir, "v2-ok.media"), "abc", { mode: 0o600 });
    await symlink(join(chatDir, "v2-ok.media"), join(chatDir, "v2-link.media"));
    await expect(openCachedFile(mediaDir, "safechat", "v2-link.media")).rejects.toMatchObject({
      status: 403,
      code: "unsafe_path",
    });

    await mkdir(join(mediaDir, "outbound"), { mode: 0o700 });
    await writeFile(join(mediaDir, "outbound", "staged"), "out", { mode: 0o600 });
    await expect(openCachedFile(mediaDir, "outbound", "staged")).rejects.toMatchObject({
      status: 400,
    });
  });

  it("AC15 rejects empty and integrity-failing downloads", async () => {
    const dir = await tempDir();
    const mediaDir = join(dir, "media");
    await expect(
      stageDownload({
        mediaDir,
        chatId: CHAT,
        maxBytes: 100,
        source: streamFromChunks([]),
      }),
    ).rejects.toMatchObject({ status: 502 });

    const chunks = syntheticChunks("ok", 2, 8);
    const data = concatChunks(chunks);
    await expect(
      stageDownload({
        mediaDir,
        chatId: CHAT,
        maxBytes: 100,
        declaredSize: data.length + 1,
        source: streamFromChunks(chunks),
      }),
    ).rejects.toMatchObject({ status: 502 });

    await expect(
      stageDownload({
        mediaDir,
        chatId: CHAT,
        maxBytes: 100,
        expectedSha256: sha256Bytes(Buffer.from("other")),
        source: streamFromChunks(chunks),
      }),
    ).rejects.toMatchObject({ status: 502 });

    const staged = await stageDownload({
      mediaDir,
      chatId: CHAT,
      maxBytes: 100,
      declaredSize: data.length,
      expectedSha256: sha256Bytes(data),
      source: streamFromChunks(chunks),
    });
    expect(staged.size).toBe(data.length);
    const published = await publishDownload(staged, deriveV2Name(ACCOUNT, CHAT, ID));
    const opened = await openCachedFile(mediaDir, CHAT, published.name);
    expect(opened.size).toBe(data.length);
    await opened.handle.close();
    expect((await lstat(published.path)).mode & 0o777).toBe(0o600);
  });

  it("AC16 maps local storage failures", async () => {
    const dir = await tempDir();
    const mediaDir = join(dir, "media");
    await expect(
      stageDownload({
        mediaDir,
        chatId: CHAT,
        maxBytes: 100,
        source: streamFromChunks([Buffer.from("abc")]),
        availableBytes: async () => 0,
      }),
    ).rejects.toMatchObject({ status: 507 });
  });

  it("AC19 builds sanitized Unicode and fallback response filenames", async () => {
    expect(sanitizeInboundFilename("דוח.pdf")).toBe("דוח.pdf");
    expect(sanitizeInboundFilename("../secret.pdf")).toBe("secret.pdf");
    expect(sanitizeInboundFilename('a"b\r\n.pdf')).toBe('a"b.pdf');
    expect(sanitizeInboundFilename("a\u202Eb.pdf")).toBe("ab.pdf");
    const generated = responseFilename({
      filename: undefined,
      kind: "document",
      messageId: "MSG1",
      mimetype: "application/pdf",
    });
    expect(generated).toBe("document-MSG1.pdf");
    const header = contentDisposition("דוח.pdf");
    expect(header).toContain('filename="___.pdf"');
    expect(header).toContain("filename*=UTF-8''");
    expect(decodeURIComponent(header.split("filename*=UTF-8''")[1] ?? "")).toBe("דוח.pdf");
    const injected = contentDisposition("evil\r\nX-Injected: 1.pdf");
    expect(injected).not.toContain("\r");
    expect(injected).not.toContain("\n");
  });
});
