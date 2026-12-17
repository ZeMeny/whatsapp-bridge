/**
 * A late 479 after a resolved send is unconfirmed, not failed.
 * The fake emits Baileys' messages.update ERROR and the CB:ack code.
 * It does not open a WhatsApp socket.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { ManualClock } from "../../src/clock.js";
import { RETRY_WAIT_MS } from "../../src/outbox/outbox.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import type { ReceiptKind } from "../../src/sessions/client.js";
import {
  cleanupDirs,
  fetchFeed,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

const GROUP = "120363012345678901@g.us";
const PN = "972501234567@s.whatsapp.net";
const LID = "1234567890@lid";
const TEXT = "See you Monday";
const SEND_TIMEOUT_MS = 5_000;
const GAP_MS = 4_000;

afterEach(cleanupDirs);

interface Posted {
  url: string;
  body: string;
}

async function start(options?: { holdSends?: boolean; holdBeforeStanza?: boolean }): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  logs: Record<string, unknown>[];
  posts: Posted[];
  dir: string;
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { sendTimeoutMs: SEND_TIMEOUT_MS });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  if (options?.holdSends) client.holdSends();
  if (options?.holdBeforeStanza) client.holdBeforeStanza();
  const logs: Record<string, unknown>[] = [];
  const posts: Posted[] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async (url, _headers, body) => {
      posts.push({ url, body });
      return { status: 200 };
    },
    logger: {
      info(obj) {
        logs.push(obj);
      },
      warn(obj) {
        logs.push(obj);
      },
    },
  });
  return { bridge, client, clock, logs, posts, dir };
}

function statuses(bridge: Bridge): string[] {
  return bridge.listOutbox().map((row) => row.status);
}

function waId(client: FakeWhatsAppClient): string {
  const id = client.calls[0]?.messageId ?? "";
  if (!id.startsWith("3EB0")) throw new Error("missing WhatsApp id");
  return id;
}

function ofType(posts: Posted[], type: string): Posted[] {
  return posts.filter((post) => post.body.includes(`"type":"${type}"`));
}

/** Baileys ERROR update and the CB:ack code, in either order. No socket. */
function emitAckPair(
  client: FakeWhatsAppClient,
  id: string,
  order: "error-first" | "code-first",
  code: number,
): void {
  const statusError = () => client.emitStatusError(id);
  const serverCode = () => client.ackError(id, code);
  if (order === "error-first") {
    statusError();
    serverCode();
  } else {
    serverCode();
    statusError();
  }
}

async function resolvedSend(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  logs: Record<string, unknown>[];
  posts: Posted[];
  dir: string;
  id: string;
  outboxId: string;
}> {
  const started = await start({ holdSends: true });
  started.bridge.enqueue({ chatId: GROUP, text: TEXT });
  started.clock.advance(0);
  await settle();
  const id = waId(started.client);
  started.client.releaseSend();
  await settle();
  const row = started.bridge.listOutbox()[0];
  expect({ status: row?.status, stanza: row?.stanzaState }).toEqual({
    status: "sent",
    stanza: "handed",
  });
  const outboxId = row?.id ?? "";
  return { ...started, id, outboxId };
}

describe("late 479 error ack", () => {
  it.each(["error-first", "code-first"] as const)(
    "stores 479 and stays unconfirmed when %s arrives after the send resolved",
    async (order) => {
      const { bridge, client, clock, logs, posts, id, outboxId } = await resolvedSend();
      try {
        const beforeFailed = ofType(posts, "outbox.failed").length;
        emitAckPair(client, id, order, 479);
        await settle();
        const row = bridge.listOutbox()[0];
        expect({
          status: row?.status,
          error: row?.error,
          calls: client.calls.length,
          failed: ofType(posts, "outbox.failed").length - beforeFailed,
        }).toEqual({
          status: "unconfirmed",
          error: "ack error 479 after send",
          calls: 1,
          failed: 0,
        });
        expect(row?.error).not.toContain("ERROR");
        const noted = logs.find((line) => line.event === "outbox_unconfirmed");
        expect(noted).toEqual({
          event: "outbox_unconfirmed",
          id: outboxId,
          server: "g.us",
          code: "479",
        });
        expect(JSON.stringify(noted)).not.toContain(TEXT);
        expect(JSON.stringify(noted)).not.toContain(GROUP);
        const hooks = ofType(posts, "outbox.unconfirmed");
        expect(hooks).toHaveLength(1);
        expect(hooks[0]?.url).toBe("https://example.invalid/webhook/assistant");
        expect(JSON.parse(hooks[0]?.body ?? "{}")).toMatchObject({
          type: "outbox.unconfirmed",
          account: "main",
          id: outboxId,
          chat_id: GROUP,
        });
        expect(hooks[0]?.body).not.toContain(TEXT);

        clock.advance(RETRY_WAIT_MS + GAP_MS);
        await settle();
        expect({ status: statuses(bridge), calls: client.calls.length }).toEqual({
          status: ["unconfirmed"],
          calls: 1,
        });

        client.ack(id);
        await settle();
        expect(statuses(bridge)).toEqual(["unconfirmed"]);

        client.emitReceipt(id, "delivery");
        await settle();
        expect({
          status: statuses(bridge),
          error: bridge.listOutbox()[0]?.error,
          calls: client.calls.length,
        }).toEqual({ status: ["sent"], error: undefined, calls: 1 });
        expect(logs.find((line) => line.event === "outbox_confirmed")).toEqual({
          event: "outbox_confirmed",
          id: outboxId,
          server: "g.us",
        });
      } finally {
        await bridge.close();
      }
    },
  );

  it.each(["read", "participant"] as const)(
    "a %s receipt marks an unconfirmed row sent",
    async (kind: ReceiptKind) => {
      const { bridge, client, logs, posts, id, outboxId } = await resolvedSend();
      try {
        emitAckPair(client, id, "error-first", 479);
        await settle();
        expect(statuses(bridge)).toEqual(["unconfirmed"]);
        client.emitReceipt(id, kind);
        await settle();
        expect(statuses(bridge)).toEqual(["sent"]);
        expect(logs.find((line) => line.event === "outbox_confirmed")).toMatchObject({
          id: outboxId,
        });
        expect(ofType(posts, "outbox.failed")).toHaveLength(0);
      } finally {
        await bridge.close();
      }
    },
  );

  it("a server echo marks an unconfirmed row sent", async () => {
    const { bridge, client, logs, id, outboxId } = await resolvedSend();
    try {
      emitAckPair(client, id, "code-first", 479);
      await settle();
      client.emitServerEcho(id);
      await settle();
      expect({
        status: statuses(bridge),
        confirmed: logs.some((line) => line.event === "outbox_confirmed" && line.id === outboxId),
        calls: client.calls.length,
      }).toEqual({ status: ["sent"], confirmed: true, calls: 1 });
    } finally {
      await bridge.close();
    }
  });

  it("logs the first receipt of each kind and omits the body", async () => {
    const { bridge, client, logs, id, outboxId } = await resolvedSend();
    try {
      const kinds: ReceiptKind[] = ["server_ack", "delivery", "read", "participant", "echo"];
      client.ack(id);
      client.emitReceipt(id, "delivery");
      client.emitReceipt(id, "read");
      client.emitReceipt(id, "participant");
      client.emitServerEcho(id);
      client.ack(id);
      client.emitReceipt(id, "delivery");
      client.emitReceipt(id, "read");
      client.emitReceipt(id, "participant");
      client.emitServerEcho(id);
      await settle();
      const receipts = logs.filter((line) => line.event === "outbox_receipt");
      expect(receipts).toEqual(
        kinds.map((kind) => ({ event: "outbox_receipt", id: outboxId, kind })),
      );
      expect(JSON.stringify(receipts)).not.toContain(TEXT);
      expect(JSON.stringify(receipts)).not.toContain(GROUP);
    } finally {
      await bridge.close();
    }
  });

  it.each(["delivery", "read", "participant", "echo"] as const)(
    "a %s recorded while the row was sent confirms the later 479",
    async (kind) => {
      const { bridge, client, logs, posts, id, outboxId } = await resolvedSend();
      try {
        if (kind === "echo") client.emitServerEcho(id);
        else client.emitReceipt(id, kind);
        await settle();
        expect(statuses(bridge)).toEqual(["sent"]);
        emitAckPair(client, id, "error-first", 479);
        await settle();
        expect({
          status: statuses(bridge),
          error: bridge.listOutbox()[0]?.error,
          calls: client.calls.length,
          failed: ofType(posts, "outbox.failed").length,
          unconfirmed: ofType(posts, "outbox.unconfirmed").length,
        }).toEqual({
          status: ["sent"],
          error: undefined,
          calls: 1,
          failed: 0,
          unconfirmed: 0,
        });
        expect(logs.some((line) => line.event === "outbox_unconfirmed")).toBe(false);
        expect(logs.find((line) => line.event === "outbox_confirmed")).toMatchObject({
          id: outboxId,
          server: "g.us",
        });
      } finally {
        await bridge.close();
      }
    },
  );

  it("a server ack before the 479 leaves the row unconfirmed", async () => {
    const { bridge, client, posts, id } = await resolvedSend();
    try {
      client.ack(id);
      await settle();
      emitAckPair(client, id, "code-first", 479);
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        calls: client.calls.length,
        failed: ofType(posts, "outbox.failed").length,
        unconfirmed: ofType(posts, "outbox.unconfirmed").length,
      }).toEqual({
        status: ["unconfirmed"],
        error: "ack error 479 after send",
        calls: 1,
        failed: 0,
        unconfirmed: 1,
      });
    } finally {
      await bridge.close();
    }
  });

  it("logs the LID server the socket was given", async () => {
    const { bridge, client, clock, logs } = await start({ holdSends: true });
    try {
      client.setLidMapping(PN, LID);
      bridge.enqueue({ chatId: PN, text: TEXT });
      clock.advance(0);
      await settle();
      const id = waId(client);
      client.releaseSend();
      await settle();
      client.ackError(id, 479);
      await settle();
      const noted = logs.find((line) => line.event === "outbox_unconfirmed");
      expect(noted).toMatchObject({ server: "lid" });
      expect(JSON.stringify(noted)).not.toContain(PN);
      expect(JSON.stringify(noted)).not.toContain(TEXT);
    } finally {
      await bridge.close();
    }
  });

  it("returns unconfirmed from the API and the CLI", async () => {
    const { bridge, client, dir, id, outboxId } = await resolvedSend();
    try {
      emitAckPair(client, id, "error-first", 479);
      await settle();
      const headers = { authorization: `Bearer ${bridge.token()}` };
      const listed = await fetch(`${bridge.baseUrl()}/v1/outbox?status=unconfirmed`, { headers });
      const body = (await listed.json()) as { outbox?: { id?: string; status?: string }[] };
      expect(listed.status).toBe(200);
      expect(body.outbox).toEqual([
        expect.objectContaining({ id: outboxId, status: "unconfirmed" }),
      ]);
      const sent = await fetch(`${bridge.baseUrl()}/v1/outbox?status=sent`, { headers });
      const sentBody = (await sent.json()) as { outbox?: unknown[] };
      expect(sentBody.outbox).toEqual([]);

      const { runCli } = await import("../../src/cli/wab.js");
      const env = { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() };
      const yes: string[] = [];
      const yesCode = await runCli(["outbox", "--status", "unconfirmed"], env, {
        stdout: (text) => yes.push(text),
        stderr: () => undefined,
      });
      const no: string[] = [];
      const noCode = await runCli(["outbox", "--status", "sent"], env, {
        stdout: (text) => no.push(text),
        stderr: () => undefined,
      });
      expect(yesCode).toBe(0);
      expect(noCode).toBe(0);
      const yesBody = JSON.parse(yes.join("")) as { outbox: { id: string; status: string }[] };
      const noBody = JSON.parse(no.join("")) as { outbox: { id: string }[] };
      expect(yesBody.outbox.map((row) => row.status)).toEqual(["unconfirmed"]);
      expect(yesBody.outbox.map((row) => row.id)).toEqual([outboxId]);
      expect(noBody.outbox).toEqual([]);
    } finally {
      await bridge.close();
    }
  });
});

describe("unchanged error ack rules", () => {
  it.each(["error-first", "code-first"] as const)(
    "stores 479 and fails when %s arrives before the send resolves",
    async (order) => {
      const { bridge, client, clock, posts } = await start({ holdSends: true });
      try {
        bridge.enqueue({ chatId: GROUP, text: TEXT });
        clock.advance(0);
        await settle();
        const id = waId(client);
        expect(bridge.listOutbox()[0]?.stanzaState).toBe("handed");
        expect(statuses(bridge)).toEqual(["sending"]);
        emitAckPair(client, id, order, 479);
        await settle();
        client.rejectSend(new Error("closed"));
        await settle();
        clock.advance(GAP_MS + SEND_TIMEOUT_MS + RETRY_WAIT_MS);
        await settle();
        expect({
          status: statuses(bridge),
          error: bridge.listOutbox()[0]?.error,
          calls: client.calls.length,
          failed: ofType(posts, "outbox.failed").length,
          unconfirmed: ofType(posts, "outbox.unconfirmed").length,
        }).toEqual({
          status: ["failed"],
          error: "ack error 479",
          calls: 1,
          failed: 1,
          unconfirmed: 0,
        });
      } finally {
        await bridge.close();
      }
    },
  );

  it.each(["error-first", "code-first"] as const)(
    "fails a 463 after the send resolves when %s arrives",
    async (order) => {
      const { bridge, client, clock, posts, id } = await resolvedSend();
      try {
        emitAckPair(client, id, order, 463);
        await settle();
        clock.advance(GAP_MS + SEND_TIMEOUT_MS + RETRY_WAIT_MS);
        await settle();
        expect({
          status: statuses(bridge),
          error: bridge.listOutbox()[0]?.error,
          calls: client.calls.length,
          failed: ofType(posts, "outbox.failed").length,
          unconfirmed: ofType(posts, "outbox.unconfirmed").length,
        }).toEqual({
          status: ["failed"],
          error: "ack error 463",
          calls: 1,
          failed: 1,
          unconfirmed: 0,
        });
      } finally {
        await bridge.close();
      }
    },
  );

  it("fails a lone ERROR after the send resolves and does not retry", async () => {
    const { bridge, client, clock, posts, id } = await resolvedSend();
    try {
      client.emitStatusError(id);
      await settle();
      clock.advance(GAP_MS + SEND_TIMEOUT_MS + RETRY_WAIT_MS);
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        calls: client.calls.length,
        failed: ofType(posts, "outbox.failed").length,
        unconfirmed: ofType(posts, "outbox.unconfirmed").length,
      }).toEqual({
        status: ["failed"],
        error: "ack error ERROR",
        calls: 1,
        failed: 1,
        unconfirmed: 0,
      });
    } finally {
      await bridge.close();
    }
  });

  it("marks a late success sent after the row is failed and does not send again", async () => {
    const { bridge, client, clock } = await start({ holdSends: true });
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      clock.advance(SEND_TIMEOUT_MS + RETRY_WAIT_MS);
      await settle();
      expect(statuses(bridge)).toEqual(["failed"]);
      client.releaseSend();
      await settle();
      clock.advance(120_000);
      await settle();
      expect({
        status: statuses(bridge),
        error: bridge.listOutbox()[0]?.error,
        calls: client.calls.length,
      }).toEqual({ status: ["sent"], error: undefined, calls: 1 });
    } finally {
      await bridge.close();
    }
  });
});
