/**
 * Own outbound messages (issue 22).
 * A successful send must store `fromMe` (the `from_me` column is 1) under the
 * id `send()` returned, and that row must not wake a messages webhook.
 * This fails until the outbox inserts that row.
 */

import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import type { ManualClock } from "../../src/clock.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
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
const TEXT = "See you Monday";

afterEach(cleanupDirs);

async function start(): Promise<{
  bridge: Bridge;
  client: FakeWhatsAppClient;
  clock: ManualClock;
  posts: string[];
}> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false });
  const clock = mondayClock();
  const client = new FakeWhatsAppClient();
  const posts: string[] = [];
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock,
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async (_url, _headers, body) => {
      posts.push(body);
      return { status: 200 };
    },
    logger: { info() {} },
  });
  return { bridge, client, clock, posts };
}

describe("outbound fromMe storage", () => {
  it("stores a successful send as fromMe and does not wake a webhook", async () => {
    const { bridge, client, clock, posts } = await start();
    try {
      bridge.enqueue({ chatId: GROUP, text: TEXT });
      clock.advance(0);
      await settle();
      expect(client.sent).toHaveLength(1);
      const returnedId = "fake-1";

      clock.advance(90_000);
      await settle();

      const stored = bridge.history({ chatId: GROUP, limit: 10 }).map((message) => ({
        id: message.id,
        fromMe: message.fromMe,
        wakes: message.wakes,
        text: message.text,
      }));
      const wakes = posts.filter((body) => body.includes('"type":"messages"'));
      expect({ stored, wakes }).toEqual({
        stored: [{ id: returnedId, fromMe: true, wakes: false, text: TEXT }],
        wakes: [],
      });
    } finally {
      await bridge.close();
    }
  });
});
