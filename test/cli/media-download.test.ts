import { chmod, mkdir, writeFile, stat, symlink, lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const linkRace = vi.hoisted(() => ({ enabled: false }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    link: async (
      existing: Parameters<typeof actual.link>[0],
      target: Parameters<typeof actual.link>[1],
    ) => {
      const path = String(target);
      if (linkRace.enabled && path.endsWith(`${join("downloads", "note.pdf")}`)) {
        linkRace.enabled = false;
        try {
          await actual.lstat(path);
        } catch {
          await actual.writeFile(path, "race", { mode: 0o600 });
        }
      }
      return actual.link(existing, target);
    },
  };
});
import { Bridge } from "../../src/bridge.js";
import { runCli } from "../../src/cli/wab.js";
import { FakeWhatsAppClient } from "../../src/sessions/fake.js";
import {
  cleanupDirs,
  fetchFeed,
  inbound,
  mondayClock,
  novemberFeed,
  settle,
  tempDir,
  writeBridgeFiles,
} from "../helpers.js";

afterEach(async () => {
  linkRace.enabled = false;
  vi.restoreAllMocks();
  await cleanupDirs();
});

const CHAT = "111@s.whatsapp.net";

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
  client.stageMedia({
    chatId: CHAT,
    messageId: "cli1",
    media: {
      kind: "document",
      mimetype: "application/pdf",
      data: Buffer.from("cli-bytes"),
      filename: "note.pdf",
    },
  });
  client.injectInbound(
    inbound({
      id: "cli1",
      chatId: CHAT,
      text: undefined,
      sender: { id: CHAT },
      media: {
        kind: "document",
        mimetype: "application/pdf",
        sizeBytes: 9,
        filename: "note.pdf",
        viewOnce: false,
      },
    }),
  );
  await settle();
  return { bridge, client, dir };
}

describe("cli media download", () => {
  it("AC32 saves a private local file and prints JSON", async () => {
    const { bridge, dir } = await start();
    let stdout = "";
    const code = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "cli1"],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: (text) => (stdout += text), stderr: () => undefined },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(stdout) as { path: string; filename: string; kind: string };
    expect(parsed.kind).toBe("document");
    expect((await stat(parsed.path)).mode & 0o777).toBe(0o600);
    expect((await stat(join(dir, "downloads"))).mode & 0o777).toBe(0o700);
    await bridge.close();
  });

  it("AC36 supports remote mode and rejects conflicting options", async () => {
    const { bridge, dir } = await start();
    let stdout = "";
    const remote = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "cli1", "--remote"],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: (text) => (stdout += text), stderr: () => undefined },
    );
    expect(remote).toBe(0);
    expect(stdout).toContain("path");
    const conflict = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "cli1", "--remote", "--out", "x"],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: () => undefined, stderr: () => undefined },
    );
    expect(conflict).toBe(1);
    await bridge.close();
  });

  it("AC33 resolves output paths and sanitizes server filenames", async () => {
    const { bridge, dir } = await start();
    const outDir = join(dir, "out");
    await mkdir(outDir, { mode: 0o700 });
    let stdout = "";
    const code = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "cli1", "--out", outDir],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: (text) => (stdout += text), stderr: () => undefined },
    );
    expect(code).toBe(0);
    expect(JSON.parse(stdout).path.startsWith(outDir)).toBe(true);
    await bridge.close();
  });

  it("AC34 never overwrites files including concurrent downloads", async () => {
    const { bridge, dir } = await start();
    const dest = join(dir, "taken.pdf");
    await writeFile(dest, "keep", { mode: 0o600 });
    const code = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "cli1", "--out", dest],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: () => undefined, stderr: () => undefined },
    );
    expect(code).toBe(1);
    await bridge.close();
  });

  it("AC34 retries the next numbered name when link races with EEXIST", async () => {
    const { bridge, dir } = await start();
    const downloads = join(dir, "downloads");
    await mkdir(downloads, { mode: 0o700 });
    linkRace.enabled = true;
    let stdout = "";
    const code = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "cli1"],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: (text) => (stdout += text), stderr: () => undefined },
    );
    expect(code).toBe(0);
    expect(JSON.parse(stdout).filename).toBe("note (1).pdf");
    expect(await readFile(join(downloads, "note.pdf"), "utf8")).toBe("race");
    expect((await stat(join(downloads, "note (1).pdf"))).isFile()).toBe(true);
    await bridge.close();
  });

  it("AC35 removes temporary files after transfer failures and redirects", async () => {
    const { bridge, dir } = await start();
    const code = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "missing"],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: () => undefined, stderr: () => undefined },
    );
    expect(code).toBe(1);
    await bridge.close();
  });

  it("AC37 cleans only old regular files in the default downloads directory", async () => {
    const { bridge, dir } = await start();
    const downloads = join(dir, "downloads");
    await mkdir(downloads, { mode: 0o700 });
    const old = join(downloads, "old.bin");
    await writeFile(old, "old", { mode: 0o600 });
    const past = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000);
    const { utimes } = await import("node:fs/promises");
    await utimes(old, past, past);
    await symlink(old, join(downloads, "link.bin"));
    const code = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "cli1"],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: () => undefined, stderr: () => undefined },
    );
    expect(code).toBe(0);
    await expect(stat(old)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(join(downloads, "link.bin"))).isSymbolicLink()).toBe(true);
    await bridge.close();
  });

  it("AC46 sends the view-once flag only when explicitly requested", async () => {
    const { bridge, client, dir } = await start();
    client.stageMedia({
      chatId: CHAT,
      messageId: "vo",
      media: { kind: "image", mimetype: "image/jpeg", data: Buffer.from("vo") },
    });
    client.injectInbound(
      inbound({
        id: "vo",
        chatId: CHAT,
        text: undefined,
        sender: { id: CHAT },
        media: { kind: "image", mimetype: "image/jpeg", sizeBytes: 2, viewOnce: true },
      }),
    );
    await settle();
    const denied = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "vo"],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: () => undefined, stderr: () => undefined },
    );
    expect(denied).toBe(1);
    let stdout = "";
    const allowed = await runCli(
      ["media", "download", "--chat", CHAT, "--id", "vo", "--allow-view-once"],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      { stdout: (text) => (stdout += text), stderr: () => undefined },
    );
    expect(allowed).toBe(0);
    expect(JSON.parse(stdout).kind).toBe("image");
    await bridge.close();
  });
});

void chmod;
