import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileTypeFromBuffer } from "file-type";
import { afterEach, describe, expect, it } from "vitest";
import { detectOutboundMedia, sanitizeFilename } from "../../src/media/outbound.js";
import { cleanupDirs, tempDir } from "../helpers.js";
import {
  gifBytes,
  jpegBytes,
  mp3Bytes,
  mp4Bytes,
  oggOpusBytes,
  oggVorbisBytes,
  pdfBytes,
  pngBytes,
  unknownBytes,
  webpBytes,
} from "./fixtures.js";

afterEach(cleanupDirs);

async function staged(name: string, bytes: Buffer): Promise<string> {
  const dir = await tempDir();
  const path = join(dir, name);
  await writeFile(path, bytes);
  return path;
}

describe("outbound media detection", () => {
  it("builds fixtures that file-type recognizes", async () => {
    expect((await fileTypeFromBuffer(jpegBytes()))?.mime).toBe("image/jpeg");
    expect((await fileTypeFromBuffer(pngBytes()))?.mime).toBe("image/png");
    expect((await fileTypeFromBuffer(pdfBytes()))?.mime).toBe("application/pdf");
    expect((await fileTypeFromBuffer(mp4Bytes()))?.mime).toBe("video/mp4");
    expect((await fileTypeFromBuffer(mp3Bytes()))?.mime).toBe("audio/mpeg");
    expect((await fileTypeFromBuffer(oggOpusBytes()))?.mime).toMatch(/^audio\/ogg\b/);
    expect((await fileTypeFromBuffer(oggVorbisBytes()))?.mime).toMatch(/^audio\/ogg\b/);
    expect((await fileTypeFromBuffer(webpBytes()))?.mime).toBe("image/webp");
    expect((await fileTypeFromBuffer(gifBytes()))?.mime).toBe("image/gif");
  });

  it("AC9 detects kind and MIME from magic bytes despite a misleading filename", async () => {
    const cases: { bytes: Buffer; filename: string; kind: string; mime: string }[] = [
      { bytes: jpegBytes(), filename: "photo.txt", kind: "image", mime: "image/jpeg" },
      { bytes: pngBytes(), filename: "photo.bin", kind: "image", mime: "image/png" },
      { bytes: mp4Bytes(), filename: "clip.dat", kind: "video", mime: "video/mp4" },
      { bytes: mp3Bytes(), filename: "song.wav", kind: "audio", mime: "audio/mpeg" },
      {
        bytes: oggOpusBytes(),
        filename: "note.bin",
        kind: "audio",
        mime: "audio/ogg; codecs=opus",
      },
      { bytes: oggVorbisBytes(), filename: "note.bin", kind: "audio", mime: "audio/ogg" },
      { bytes: pdfBytes(), filename: "doc.jpg", kind: "document", mime: "application/pdf" },
    ];
    for (const item of cases) {
      const path = await staged("upload", item.bytes);
      const detected = await detectOutboundMedia({ path, filename: item.filename });
      expect(detected).toMatchObject({ kind: item.kind, mimetype: item.mime });
    }
  });

  it("AC10 sends WebP GIF and unknown files as documents and honors MIME fallbacks", async () => {
    const webp = await detectOutboundMedia({
      path: await staged("a", webpBytes()),
      filename: "sticker.webp",
    });
    expect(webp).toMatchObject({ kind: "document", mimetype: "image/webp" });

    const gif = await detectOutboundMedia({
      path: await staged("b", gifBytes()),
      filename: "anim.gif",
    });
    expect(gif).toMatchObject({ kind: "document", mimetype: "image/gif" });

    const unknown = await detectOutboundMedia({
      path: await staged("c", unknownBytes()),
    });
    expect(unknown).toMatchObject({ kind: "document", mimetype: "application/octet-stream" });

    const fromExt = await detectOutboundMedia({
      path: await staged("d", unknownBytes()),
      filename: "notes.txt",
    });
    expect(fromExt).toMatchObject({ kind: "document", mimetype: "text/plain" });

    const forced = await detectOutboundMedia({
      path: await staged("e", unknownBytes()),
      filename: "notes.txt",
      mime: "application/pdf",
    });
    expect(forced).toMatchObject({ kind: "document", mimetype: "application/pdf" });

    const asImage = await detectOutboundMedia({
      path: await staged("f", webpBytes()),
      filename: "sticker.webp",
      as: "image",
    });
    expect(asImage.kind).toBe("image");
  });

  it("AC11 honors as=document for a JPEG and rejects an invalid as", async () => {
    const detected = await detectOutboundMedia({
      path: await staged("jpeg", jpegBytes()),
      filename: "photo.jpg",
      as: "document",
    });
    expect(detected).toMatchObject({ kind: "document", mimetype: "image/jpeg" });
    await expect(
      detectOutboundMedia({
        path: await staged("jpeg2", jpegBytes()),
        as: "sticker",
      }),
    ).rejects.toThrow(/as/i);
  });

  it("AC13 sanitizes display filenames", () => {
    expect(sanitizeFilename(undefined)).toBeUndefined();
    expect(sanitizeFilename("")).toBe("file");
    expect(sanitizeFilename("  report.pdf  ")).toBe("report.pdf");
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("C:\\\\temp\\\\notes.txt")).toBe("notes.txt");
    expect(sanitizeFilename("dir/sub/file name.pdf")).toBe("file name.pdf");
    expect(sanitizeFilename("a\u0000b\nc.txt")).toBe("abc.txt");
    expect(sanitizeFilename(".")).toBe("file");
    expect(sanitizeFilename("..")).toBe("file");
    expect(sanitizeFilename("שלום.pdf")).toBe("שלום.pdf");
    const long = `${"א".repeat(200)}.pdf`;
    const sanitized = sanitizeFilename(long);
    expect(sanitized).toBeDefined();
    expect(Buffer.byteLength(sanitized ?? "", "utf8")).toBeLessThanOrEqual(255);
    expect(sanitized?.includes("\uFFFD")).toBe(false);
  });
});
