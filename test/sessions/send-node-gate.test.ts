import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import "../../src/sessions/register-send-node-hook.js";
import {
  patchBaileysSocketSource,
  wrapSendNode,
  type SendNodeGate,
} from "../../src/sessions/send-node-gate.js";

const require = createRequire(import.meta.url);
const socketPath = require.resolve("baileys/lib/Socket/socket.js");

describe("Baileys sendNode gate", () => {
  it("patches the installed rc14 sendNode so a refused message is thrown before encode", () => {
    const source = readFileSync(socketPath, "utf8");
    expect(source).toContain("logger.trace({ xml: binaryNodeToString(frame), msg: 'xml send' });");
    expect(source).not.toContain(
      "logger.trace({ xml: binaryNodeToString(frame), msg: 'xml send' },",
    );
    const patched = patchBaileysSocketSource(source);
    const gateAt = patched.indexOf("throw new Error('send superseded')");
    const encodeAt = patched.indexOf("const buff = encodeBinaryNode(frame);");
    expect(gateAt).toBeGreaterThan(0);
    expect(encodeAt).toBeGreaterThan(gateAt);
    expect(patched).toContain("sendNodeGate,");

    const gate: SendNodeGate = { claim: null };
    let encoded = 0;
    const sendNode = wrapSendNode((frame) => {
      encoded += 1;
      return frame.tag;
    }, gate);
    expect(sendNode({ tag: "iq", attrs: { to: "120363012345678901@g.us" } })).toBe("iq");
    gate.claim = () => false;
    expect(() =>
      sendNode({ tag: "message", attrs: { to: "120363012345678901@g.us", id: "1" } }),
    ).toThrow("send superseded");
    expect(encoded).toBe(1);
    gate.claim = (frame) => frame.attrs?.id === "2";
    expect(sendNode({ tag: "message", attrs: { to: "120363012345678901@g.us", id: "2" } })).toBe(
      "message",
    );
    expect(encoded).toBe(2);
    expect(() =>
      sendNode({ tag: "message", attrs: { id: "3", to: "120363012345678901@g.us" } }),
    ).toThrow("send superseded");
    expect(encoded).toBe(2);
  });

  it("rewrites the loaded Baileys socket so relayMessage closes over the gate", async () => {
    const socket = await import("baileys/lib/Socket/socket.js");
    const source = socket.makeSocket.toString();
    const gateAt = source.indexOf("send superseded");
    const encodeAt = source.indexOf("encodeBinaryNode");
    expect(gateAt).toBeGreaterThan(0);
    expect(encodeAt).toBeGreaterThan(gateAt);
  });
});
