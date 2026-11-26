import { createRequire } from "node:module";
import { afterEach, describe, expect, it } from "vitest";
import { installLibsignalConsoleGuards } from "../../src/sessions/baileys.js";

const require = createRequire(import.meta.url);
const SessionRecord = require("libsignal").SessionRecord as new () => {
  closeSession(session: {
    indexInfo: { baseKey: Buffer; remoteIdentityKey: Buffer; closed: number };
  }): void;
};

describe("libsignal console", () => {
  const original = {
    info: console.info,
    warn: console.warn,
    error: console.error,
  };

  afterEach(() => {
    console.info = original.info;
    console.warn = original.warn;
    console.error = original.error;
  });

  it("drops session key dumps and keeps other console output", () => {
    const seen: string[] = [];
    const recordArgs = (...args: unknown[]): void => {
      seen.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
    };
    console.info = recordArgs;
    console.warn = recordArgs;
    console.error = recordArgs;
    installLibsignalConsoleGuards();

    const baseKey = Buffer.from("0123456789abcdef0123456789abcdef");
    const remoteIdentityKey = Buffer.from("fedcba9876543210fedcba9876543210");
    const record = new SessionRecord();
    const session = { indexInfo: { baseKey, remoteIdentityKey, closed: -1 } };
    record.closeSession(session);
    session.indexInfo.closed = Date.now();
    record.closeSession(session);
    console.info("ordinary notice");
    console.warn("ordinary warning");

    const dumped = seen.join("\n");
    expect(dumped).not.toContain("baseKey");
    expect(dumped).not.toContain("remoteIdentityKey");
    expect(dumped).not.toContain("Closing session");
    expect(dumped).not.toContain("Session already closed");
    expect(dumped).toContain("ordinary notice");
    expect(dumped).toContain("ordinary warning");
  });
});
