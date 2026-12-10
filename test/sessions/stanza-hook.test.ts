/**
 * The stanza hook reads a message id from Baileys' trace line and drops the xml.
 * A hook that never ran is class (b). No socket is opened.
 */

import { describe, expect, it } from "vitest";
import {
  classifyStanzaAttempt,
  createStanzaHookLogger,
  livenessProbeNode,
  messageIdFromXmlSend,
} from "../../src/sessions/baileys.js";

describe("stanza hook", () => {
  it("reads a message id, ignores an iq, and drops the xml", () => {
    const ids: string[] = [];
    const lines: Record<string, unknown>[] = [];
    const logger = createStanzaHookLogger(
      (id) => {
        ids.push(id);
      },
      {
        warn(obj) {
          lines.push(obj);
        },
      },
    );
    expect(logger.level).toBe("trace");
    const message = "<message id='3EB0ABCDEF1234567890' to='120363012345678901@g.us'/>";
    const iq = "<iq id='1' xmlns='usync'><user jid='972501234567@s.whatsapp.net'/></iq>";
    logger.trace({ xml: message, msg: "xml send" });
    logger.trace({ xml: iq, msg: "xml send" });
    logger.trace({ xml: message, msg: "recv xml" });
    expect(ids).toEqual(["3EB0ABCDEF1234567890"]);
    expect(messageIdFromXmlSend(message)).toBe("3EB0ABCDEF1234567890");
    expect(messageIdFromXmlSend(iq)).toBeUndefined();
    expect(JSON.stringify(lines)).not.toContain("3EB0ABCDEF1234567890");
    expect(JSON.stringify(lines)).not.toContain("<message");
    expect(JSON.stringify(lines)).not.toContain("972501234567");

    const body = "parcel left at the gate";
    logger.warn({ xml: `<message id='3EB0SECRET'><body>${body}</body></message>` }, "xml warn");
    const warned = JSON.stringify(lines);
    expect(warned).not.toContain(body);
    expect(warned).not.toContain("3EB0SECRET");
    expect(lines[0]?.xml).toBe("[redacted]");
  });

  it("counts an iq trace as the hook being alive and not as a message", () => {
    const messages: string[] = [];
    const traces: number[] = [];
    const logger = createStanzaHookLogger(
      (id) => {
        messages.push(id);
      },
      { warn() {} },
      () => {
        traces.push(1);
      },
    );
    logger.trace({ xml: "<iq id='1' xmlns='usync'/>", msg: "xml send" });
    expect(messages).toEqual([]);
    expect(traces).toEqual([1]);
  });

  it("treats a silent hook as handed and a live miss as clear", () => {
    expect(classifyStanzaAttempt({ hookActive: false, traceSeen: false, stanzaSeen: false })).toBe(
      "handed",
    );
    expect(classifyStanzaAttempt({ hookActive: true, traceSeen: false, stanzaSeen: false })).toBe(
      "handed",
    );
    expect(classifyStanzaAttempt({ hookActive: true, traceSeen: true, stanzaSeen: false })).toBe(
      "clear",
    );
    expect(classifyStanzaAttempt({ hookActive: true, traceSeen: true, stanzaSeen: true })).toBe(
      "handed",
    );
  });
});

describe("liveness probe", () => {
  it("is a ping IQ, not a usync query", () => {
    expect(livenessProbeNode()).toEqual({
      tag: "iq",
      attrs: { to: "@s.whatsapp.net", type: "get", xmlns: "w:p" },
      content: [{ tag: "ping", attrs: {} }],
    });
  });
});
