import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupDirs, tempDir } from "../helpers.js";

afterEach(cleanupDirs);

describe("run.sh", () => {
  it("keeps a single instance and restarts a killed child without touching auth", async () => {
    const dir = await tempDir();
    const auth = join(dir, "accounts", "eliezer", "auth");
    await mkdir(auth, { recursive: true });
    await writeFile(join(auth, "creds.json"), '{"registered":true}\n');
    const mark = join(dir, "marks.txt");
    const childScript = join(dir, "child.mjs");
    await writeFile(
      childScript,
      `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.MARK, String(process.pid) + "\\n");\nsetInterval(() => {}, 1000);\n`,
    );
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const env = {
      ...process.env,
      WAB_DATA_DIR: dir,
      WAB_RESTART_DELAY: "1",
      WAB_CHILD_CMD: `node ${childScript}`,
      WAB_ALLOW_REAL_SOCKET: "0",
      MARK: mark,
    };
    const first = spawn("sh", ["scripts/run.sh"], {
      cwd: root,
      env,
      detached: true,
      stdio: "ignore",
    });
    try {
      await waitFor(async () => {
        try {
          return (await readFile(mark, "utf8")).trim().length > 0;
        } catch {
          return false;
        }
      });
      const firstPid = Number((await readFile(mark, "utf8")).trim().split("\n")[0]);
      const second = spawn("sh", ["scripts/run.sh"], { cwd: root, env });
      const secondOut = await collect(second);
      expect(secondOut).toContain("already running");
      expect(second.exitCode).toBe(0);
      process.kill(firstPid, "SIGKILL");
      await waitFor(async () => {
        try {
          return (await readFile(mark, "utf8")).trim().split("\n").length >= 2;
        } catch {
          return false;
        }
      });
      const creds = await readFile(join(auth, "creds.json"), "utf8");
      expect(creds).toContain('"registered":true');
    } finally {
      stop(first);
    }
  });
});

function stop(child: ChildProcess): void {
  try {
    if (child.pid) process.kill(-child.pid, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
}

async function collect(child: ChildProcess): Promise<string> {
  let text = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  child.stdout?.on("data", (chunk: Buffer) => {
    text += chunk.toString();
  });
  await new Promise<void>((resolve, reject) => {
    child.on("exit", () => resolve());
    child.on("error", reject);
  });
  return text;
}

async function waitFor(check: () => Promise<boolean>): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < 15_000) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out");
}
