/** Minimal containers that `file-type` can identify. Built in code; no private media. */

export function jpegBytes(): Buffer {
  return Buffer.from([
    0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
    0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
  ]);
}

export function pngBytes(): Buffer {
  return Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  );
}

export function pdfBytes(): Buffer {
  return Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
}

export function gifBytes(): Buffer {
  return Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "binary");
}

export function webpBytes(): Buffer {
  const header = Buffer.alloc(20);
  header.write("RIFF", 0);
  header.writeUInt32LE(12, 4);
  header.write("WEBP", 8);
  header.write("VP8 ", 12);
  header.writeUInt32LE(0, 16);
  return header;
}

export function mp4Bytes(): Buffer {
  const ftyp = Buffer.alloc(24);
  ftyp.writeUInt32BE(24, 0);
  ftyp.write("ftyp", 4);
  ftyp.write("isom", 8);
  ftyp.writeUInt32BE(0x200, 12);
  ftyp.write("isom", 16);
  ftyp.write("iso2", 20);
  return ftyp;
}

export function mp3Bytes(): Buffer {
  const frame = Buffer.alloc(16);
  frame[0] = 0xff;
  frame[1] = 0xfb;
  frame[2] = 0x90;
  frame[3] = 0x00;
  return frame;
}

export function oggOpusBytes(): Buffer {
  const page = Buffer.alloc(47);
  page.write("OggS", 0);
  page[4] = 0;
  page[5] = 0x02;
  page.writeUInt32LE(1, 14);
  page[26] = 1;
  page[27] = 19;
  page.write("OpusHead", 28);
  page[36] = 1;
  page[37] = 2;
  return page;
}

export function oggVorbisBytes(): Buffer {
  const page = Buffer.alloc(40);
  page.write("OggS", 0);
  page[5] = 0x02;
  page.writeUInt32LE(1, 14);
  page[26] = 1;
  page[27] = 7;
  page[28] = 0x01;
  page.write("vorbis", 29);
  return page;
}

export function unknownBytes(): Buffer {
  return Buffer.from("not-a-known-container");
}
