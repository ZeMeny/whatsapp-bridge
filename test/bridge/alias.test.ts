import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  mondayClock,
  novemberFeed,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

afterEach(cleanupDirs);

const CHAT = "972501234567@s.whatsapp.net";

async function start(): Promise<{ bridge: Bridge; token: string }> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false });
  const configPath = join(dir, "config.yaml");
  const yaml = await readFile(configPath, "utf8");
  await writeFile(configPath, yaml.replace("account:\n  name: eliezer", "account:\n  name: main"));
  const bridge = await Bridge.start({
    dataDir: dir,
    client: new FakeWhatsAppClient(),
    clock: mondayClock(),
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async () => ({ status: 200 }),
    logger: { info() {} },
  });
  return { bridge, token: "test-token" };
}

async function send(bridge: Bridge, token: string, path: string): Promise<Response> {
  return fetch(`${bridge.baseUrl()}${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ chat: CHAT, text: "hello" }),
  });
}

describe("account path alias", () => {
  it("enqueues one row for /v1/send and one row for /v1/<account>/send", async () => {
    const { bridge, token } = await start();
    const canonical = await send(bridge, token, "/v1/send");
    const aliased = await send(bridge, token, "/v1/main/send");
    const foreign = await send(bridge, token, "/v1/other/send");
    expect(canonical.status).toBe(202);
    expect(aliased.status).toBe(202);
    expect(foreign.status).toBe(404);
    const outbox = (await (
      await fetch(`${bridge.baseUrl()}/v1/outbox`, {
        headers: { authorization: `Bearer ${token}` },
      })
    ).json()) as { outbox: unknown[] };
    expect(outbox.outbox).toHaveLength(2);
    await bridge.close();
  });

  it("returns the same chat list for /v1/chats and /v1/<account>/chats", async () => {
    const { bridge, token } = await start();
    const headers = { authorization: `Bearer ${token}` };
    const canonical = await fetch(`${bridge.baseUrl()}/v1/chats`, { headers });
    const aliased = await fetch(`${bridge.baseUrl()}/v1/main/chats`, { headers });
    const foreign = await fetch(`${bridge.baseUrl()}/v1/other/chats`, { headers });
    expect(canonical.status).toBe(200);
    expect(aliased.status).toBe(200);
    expect(foreign.status).toBe(404);
    expect(await aliased.json()).toEqual(await canonical.json());
    await bridge.close();
  });
});
