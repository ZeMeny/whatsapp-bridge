import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { runCli } from "../../src/cli/wab.js";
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

async function start() {
  const dir = await tempDir();
  await writeBridgeFiles(dir);
  const client = new FakeWhatsAppClient();
  const bridge = await Bridge.start({
    dataDir: dir,
    client,
    clock: mondayClock(),
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async () => ({ status: 200 }),
    logger: { info() {} },
  });
  return { bridge, dir };
}

describe("polls API", () => {
  it("lists polls and returns 404 for an unknown poll", async () => {
    const { bridge } = await start();
    const headers = { authorization: "Bearer test-token" };
    const list = await fetch(bridge.baseUrl() + "/v1/polls", { headers });
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ polls: [] });
    const alias = await fetch(bridge.baseUrl() + "/v1/main/polls?since=2026-12-31", { headers });
    expect(alias.status).toBe(200);
    const missing = await fetch(bridge.baseUrl() + "/v1/polls/NOPE", { headers });
    expect(missing.status).toBe(404);
    const noToken = await fetch(bridge.baseUrl() + "/v1/polls");
    expect(noToken.status).toBe(401);
    await bridge.close();
  });

  it("wab polls calls the polls endpoint", async () => {
    const { bridge, dir } = await start();
    const url = new URL(bridge.baseUrl());
    const out: string[] = [];
    const code = await runCli(
      ["polls"],
      { WAB_DATA_DIR: dir, WAB_API: "http://127.0.0.1:" + url.port },
      { stdout: (text) => out.push(text), stderr: (text) => out.push(text) },
    );
    expect(code).toBe(200 - 200);
    expect(out.join("")).toContain('"polls"');
    await bridge.close();
  });
});
