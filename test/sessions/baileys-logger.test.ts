import { describe, expect, it } from "vitest";
import {
  createBaileysLogger,
  deliverStanza,
  messageStanzaDestination,
} from "../../src/sessions/baileys.js";

describe("Baileys logger", () => {
  it("logs warn and error only, with message text, keys, and phone numbers removed", () => {
    const lines: Record<string, unknown>[] = [];
    const logger = createBaileysLogger({
      warn(obj) {
        lines.push(obj);
      },
    });
    expect(logger.level).toBe("warn");
    const phone = "972501234567@s.whatsapp.net";
    const group = "120363012345678901@g.us";
    const mediaKey = "MEDIAKEYVALUE1234567890abcdefEXTRA";
    logger.trace({ conversation: "hidden trace" }, "trace");
    logger.debug({ conversation: "hidden debug" }, "debug");
    logger.info({ remoteJid: phone }, "device list");
    logger.warn(
      {
        error: Object.assign(new Error(`session missing for ${phone}`), {
          output: { statusCode: 428 },
        }),
        key: { remoteJid: phone, id: "3EB0A1B2C3D4" },
        message: { conversation: "note from the wire" },
        mediaKey,
      },
      "decrypt failed",
    );
    logger.child({ jid: group }).error(`bad key ${mediaKey}`);

    expect(lines).toHaveLength(2);
    const encoded = JSON.stringify(lines);
    expect(encoded).not.toContain("972501234567");
    expect(encoded).not.toContain("120363012345678901");
    expect(encoded).not.toContain("note from the wire");
    expect(encoded).not.toContain(mediaKey);
    expect(encoded).not.toContain("hidden trace");
    expect(encoded).not.toContain("device list");
    expect(lines[0]).toMatchObject({
      event: "baileys",
      level: "warn",
      msg: "decrypt failed",
      message: "[redacted]",
      mediaKey: "[redacted]",
      key: { remoteJid: "[jid]", id: "3EB0A1B2C3D4" },
      error: { message: "session missing for [jid]", statusCode: 428 },
    });
    expect(lines[1]).toMatchObject({
      event: "baileys",
      level: "error",
      jid: "[jid]",
    });
    expect(String(lines[1]?.msg)).toContain("[redacted]");
    expect(String(lines[1]?.msg)).not.toContain("1234567890");
  });

  it("claims only the matching chat's message stanza and does not log the body", () => {
    const lines: Record<string, unknown>[] = [];
    const claimed: string[] = [];
    const group = "120363012345678901@g.us";
    const other = "120363000000000000@g.us";
    const body = "secret body must not be logged";
    const logger = createBaileysLogger(
      {
        warn(obj) {
          lines.push(obj);
        },
      },
      {},
      (destination) => {
        claimed.push(destination);
        return destination !== "blocked@g.us";
      },
    );
    logger.level = "trace";
    const message = `<message id='3EB0' to='${group}' type='text'>\n${body}\n</message>`;
    const iq = `<iq id='1' to='${group}' type='get'/>`;
    logger.trace({ xml: message, msg: "xml send" }, "xml send");
    logger.trace({ xml: iq, msg: "xml send" }, "xml send");
    logger.trace(
      { xml: `<message id='9' to='${other}' type='text'/>`, msg: "xml send" },
      "xml send",
    );
    expect(claimed).toEqual([group, other]);
    expect(lines).toEqual([]);
    expect(JSON.stringify(lines)).not.toContain(body);
    expect(messageStanzaDestination(message)).toBe(group);
    expect(messageStanzaDestination(iq)).toBeUndefined();
    expect(() => deliverStanza(`<message to='blocked@g.us'/>`, () => false)).toThrow(
      "send superseded",
    );
  });

  it("redacts spaced phone numbers and stanza bodies", () => {
    const lines: Record<string, unknown>[] = [];
    const logger = createBaileysLogger({
      warn(obj) {
        lines.push(obj);
      },
    });
    const body = "parcel left at the gate";
    logger.warn(
      {
        node: `<message from="+972 50-123-4567"><body>${body}</body></message>`,
      },
      `mex failed for (972) 50-123-4567 and 972-50-123-4567 on 2026-11-26 <body>${body}</body>`,
    );
    const encoded = JSON.stringify(lines);
    expect(lines[0]?.node).toBe("[redacted]");
    expect(encoded).not.toContain(body);
    expect(encoded).not.toContain("50-123-4567");
    expect(encoded).not.toContain("(972)");
    expect(encoded).toContain("2026-11-26");
    expect(String(lines[0]?.msg)).toContain("<body>[redacted]</body>");
  });
});
