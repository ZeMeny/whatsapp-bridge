import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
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
import { pdfBytes } from "../media/fixtures.js";

const CHAT = "972501234567@s.whatsapp.net";

afterEach(cleanupDirs);

async function startBridge(): Promise<{ bridge: Bridge; dir: string }> {
  const dir = await tempDir();
  await writeBridgeFiles(dir, { shabbat: false, maxOutboundBytes: 1024 });
  const bridge = await Bridge.start({
    dataDir: dir,
    client: new FakeWhatsAppClient(),
    clock: mondayClock(),
    fetchImpl: fetchFeed(novemberFeed()),
    postImpl: async () => ({ status: 200 }),
    logger: { info() {} },
  });
  return { bridge, dir };
}

function capture(): {
  io: { stdout: (text: string) => void; stderr: (text: string) => void };
  out: string[];
  err: string[];
} {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: {
      stdout: (text) => out.push(text),
      stderr: (text) => err.push(text),
    },
    out,
    err,
  };
}

describe("wab send --file", () => {
  it("AC24 streams a local file and prints the JSON response", async () => {
    const { bridge, dir } = await startBridge();
    const file = join(dir, "note.pdf");
    await writeFile(file, pdfBytes());
    const captured = capture();
    const code = await runCli(
      ["send", "--chat", CHAT, "--file", file],
      { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
      captured.io,
    );
    expect(code).toBe(0);
    const printed = JSON.parse(captured.out.join("")) as {
      id: string;
      media: { filename?: string };
    };
    expect(printed.media.filename).toBe("note.pdf");
    expect(bridge.listOutbox()[0]?.id).toBe(printed.id);
    await bridge.close();
  });

  it("AC25 rejects invalid local files and flags without a request", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false, maxOutboundBytes: 8 });
    let requests = 0;
    const server = http.createServer((_req, res) => {
      requests += 1;
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const api = `http://127.0.0.1:${address.port}`;

    const missing = capture();
    expect(
      await runCli(
        ["send", "--chat", CHAT, "--file", join(dir, "missing.pdf")],
        { WAB_DATA_DIR: dir, WAB_API: api },
        missing.io,
      ),
    ).toBe(1);

    const folder = join(dir, "folder");
    await mkdir(folder);
    const directory = capture();
    expect(
      await runCli(
        ["send", "--chat", CHAT, "--file", folder],
        { WAB_DATA_DIR: dir, WAB_API: api },
        directory.io,
      ),
    ).toBe(1);

    const emptyPath = join(dir, "empty.pdf");
    await writeFile(emptyPath, "");
    const empty = capture();
    expect(
      await runCli(
        ["send", "--chat", CHAT, "--file", emptyPath],
        { WAB_DATA_DIR: dir, WAB_API: api },
        empty.io,
      ),
    ).toBe(1);

    const bigPath = join(dir, "big.pdf");
    await writeFile(bigPath, "0123456789");
    const big = capture();
    expect(
      await runCli(
        ["send", "--chat", CHAT, "--file", bigPath],
        { WAB_DATA_DIR: dir, WAB_API: api },
        big.io,
      ),
    ).toBe(1);

    const okPath = join(dir, "ok.pdf");
    await writeFile(okPath, "1234");
    const badAs = capture();
    expect(
      await runCli(
        ["send", "--chat", CHAT, "--file", okPath, "--as", "sticker"],
        { WAB_DATA_DIR: dir, WAB_API: api },
        badAs.io,
      ),
    ).toBe(1);

    const conflict = capture();
    expect(
      await runCli(
        ["send", "--chat", CHAT, "--file", okPath, "--text", "one", "--caption", "two"],
        { WAB_DATA_DIR: dir, WAB_API: api },
        conflict.io,
      ),
    ).toBe(1);

    const fileOnly = capture();
    expect(
      await runCli(
        ["send", "--chat", CHAT, "--text", "hi", "--as", "document"],
        { WAB_DATA_DIR: dir, WAB_API: api },
        fileOnly.io,
      ),
    ).toBe(1);

    expect(requests).toBe(0);
    expect(missing.err.join("")).not.toBe("");
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  it("AC26 sends every file option as a query parameter", async () => {
    const { bridge, dir } = await startBridge();
    const file = join(dir, "local.bin");
    await writeFile(file, pdfBytes());
    const seen: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      seen.push(String(input));
      return original(input, init);
    }) as typeof fetch;
    try {
      const textCase = capture();
      expect(
        await runCli(
          [
            "send",
            "--chat",
            CHAT,
            "--file",
            file,
            "--text",
            "hello",
            "--as",
            "document",
            "--filename",
            "shown.pdf",
            "--mime",
            "application/pdf",
            "--reply-to",
            "MSG1",
            "--mention",
            "111@s.whatsapp.net",
            "--no-hold",
          ],
          { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
          textCase.io,
        ),
      ).toBe(0);
      const captionCase = capture();
      expect(
        await runCli(
          ["send", "--chat", CHAT, "--file", file, "--caption", "caption-only"],
          { WAB_DATA_DIR: dir, WAB_API: bridge.baseUrl() },
          captionCase.io,
        ),
      ).toBe(0);
    } finally {
      globalThis.fetch = original;
    }
    const first = new URL(seen[0] ?? "http://127.0.0.1/");
    expect(first.pathname).toBe("/v1/send-file");
    expect(first.searchParams.get("chat")).toBe(CHAT);
    expect(first.searchParams.get("caption")).toBe("hello");
    expect(first.searchParams.get("as")).toBe("document");
    expect(first.searchParams.get("filename")).toBe("shown.pdf");
    expect(first.searchParams.get("mime")).toBe("application/pdf");
    expect(first.searchParams.get("reply_to")).toBe("MSG1");
    expect(first.searchParams.getAll("mention")).toEqual(["111@s.whatsapp.net"]);
    expect(first.searchParams.get("no_hold")).toBe("true");
    const second = new URL(seen[1] ?? "http://127.0.0.1/");
    expect(second.searchParams.get("caption")).toBe("caption-only");
    await bridge.close();
  });

  it("AC27 aborts an upload that exceeds the timeout", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const file = join(dir, "note.pdf");
    await writeFile(file, pdfBytes());
    const server = http.createServer(() => {
      // Leave the request open until the client abort.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const captured = capture();
    const code = await runCli(
      ["send", "--chat", CHAT, "--file", file],
      {
        WAB_DATA_DIR: dir,
        WAB_API: `http://127.0.0.1:${address.port}`,
        WAB_UPLOAD_TIMEOUT_MS: "50",
      },
      captured.io,
    );
    expect(code).toBe(1);
    expect(captured.err.join("")).toMatch(/timeout|aborted|outbox/i);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
});
