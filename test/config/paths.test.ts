import { spawn, spawnSync } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../../src/bridge.js";
import { parseConfig, runtimePaths } from "../../src/config/load.js";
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

describe("runtime paths", () => {
  it("opens session_dir and leaves the marker as the only auth directory", async () => {
    const dir = await tempDir();
    await writeBridgeFiles(dir, { shabbat: false });
    const configPath = join(dir, "config.yaml");
    const yaml = await readFile(configPath, "utf8");
    await writeFile(
      configPath,
      yaml.replace("session_dir: accounts/eliezer/auth", "session_dir: accounts/kept/auth"),
    );
    const auth = join(dir, "accounts", "kept", "auth");
    await mkdir(auth, { recursive: true });
    await writeFile(join(auth, "marker"), "keep");
    const config = parseConfig(await readFile(configPath, "utf8"));
    const paths = runtimePaths(dir, config.account.session_dir);
    expect(paths.authDir).toBe(auth);
    expect(paths.qrPngPath).toBe(join(dir, "accounts", "kept", "qr.png"));

    const bridge = await Bridge.start({
      dataDir: dir,
      client: new FakeWhatsAppClient(),
      clock: mondayClock(),
      fetchImpl: fetchFeed(novemberFeed()),
      postImpl: async () => ({ status: 200 }),
      logger: { info() {} },
    });
    expect(bridge.qrPath).toBe(paths.qrPngPath);
    expect(await readFile(join(auth, "marker"), "utf8")).toBe("keep");
    expect(await readdir(join(dir, "accounts"))).toEqual(["kept"]);
    await bridge.close();
  });

  it("starts main without WAB_DATA_DIR and exits before opening a socket", async () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const built = spawnSync(
      process.execPath,
      ["node_modules/typescript/lib/tsc.js", "-p", "tsconfig.build.json"],
      { cwd: root, encoding: "utf8" },
    );
    expect(built.status, `${built.stdout}\n${built.stderr}`).toBe(0);
    const env = { ...process.env };
    delete env.WAB_DATA_DIR;
    delete env.WAB_ALLOW_REAL_SOCKET;
    const child = spawn(process.execPath, ["dist/main.js"], { cwd: root, env });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", resolve);
    });
    expect(code).toBe(1);
    expect(stderr).toContain("WAB_DATA_DIR is required");
  });
});
