import { spawn, type ChildProcess } from "node:child_process";
import { mkdir, readdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupDirs, tempDir } from "../helpers.js";

afterEach(cleanupDirs);

describe("run.sh", () => {
  it("exits when WAB_DATA_DIR is unset and creates no data directory", async () => {
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const before = new Set(await readdir(root));
    const env = { ...process.env };
    delete env.WAB_DATA_DIR;
    const child = spawn("sh", ["scripts/run.sh"], { cwd: root, env });
    const output = await collect(child);
    expect(child.exitCode).not.toBe(0);
    expect(output).toContain("WAB_DATA_DIR is required");
    const created = (await readdir(root)).filter((name) => !before.has(name));
    expect(created).toEqual([]);
  });

  it("keeps a single instance and restarts a killed child without touching auth", async () => {
    const dir = await tempDir();
    const auth = join(dir, "accounts", "main", "auth");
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

  it("resets the restart delay after a child that stayed up", async () => {
    const dir = await tempDir();
    const mark = join(dir, "marks.txt");
    const childScript = join(dir, "child.mjs");
    await writeFile(
      childScript,
      [
        'import { appendFileSync, readFileSync } from "node:fs";',
        "const mark = process.env.MARK;",
        "let count = 0;",
        "try { count = readFileSync(mark, 'utf8').split('\\n').filter(Boolean).length; } catch {}",
        "appendFileSync(mark, String(Date.now()) + '\\n');",
        "if (count === 2) setTimeout(() => process.exit(0), 3000);",
        "else process.exit(0);",
        "",
      ].join("\n"),
    );
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const env = {
      ...process.env,
      WAB_DATA_DIR: dir,
      WAB_RESTART_DELAY: "1",
      WAB_STABLE_SEC: "2",
      WAB_CHILD_CMD: `node ${childScript}`,
      WAB_ALLOW_REAL_SOCKET: "0",
      MARK: mark,
    };
    const supervisor = spawn("sh", ["scripts/run.sh"], {
      cwd: root,
      env,
      detached: true,
      stdio: "ignore",
    });
    try {
      await waitFor(async () => {
        try {
          return (await readFile(mark, "utf8")).trim().split("\n").length >= 5;
        } catch {
          return false;
        }
      }, 20_000);
      const stamps = (await readFile(mark, "utf8"))
        .trim()
        .split("\n")
        .map((line) => Number(line));
      const gap = (index: number) => (stamps[index + 1] ?? 0) - (stamps[index] ?? 0);
      expect(gap(0)).toBeGreaterThan(500);
      expect(gap(0)).toBeLessThan(2_500);
      expect(gap(1)).toBeGreaterThan(1_500);
      expect(gap(1)).toBeLessThan(3_500);
      expect(gap(2)).toBeGreaterThan(3_200);
      expect(gap(2)).toBeLessThan(6_000);
      expect(gap(3)).toBeGreaterThan(500);
      expect(gap(3)).toBeLessThan(2_500);
    } finally {
      stop(supervisor);
    }
  }, 25_000);

  it("backs off after a long run that exits non-zero", async () => {
    const dir = await tempDir();
    const mark = join(dir, "marks.txt");
    const childScript = join(dir, "child.mjs");
    await writeFile(
      childScript,
      [
        'import { appendFileSync, readFileSync } from "node:fs";',
        "const mark = process.env.MARK;",
        "let count = 0;",
        "try { count = readFileSync(mark, 'utf8').split('\\n').filter(Boolean).length; } catch {}",
        "appendFileSync(mark, String(Date.now()) + '\\n');",
        "if (count === 0) setTimeout(() => process.exit(1), 3000);",
        "else if (count < 3) process.exit(1);",
        "else process.exit(0);",
        "",
      ].join("\n"),
    );
    const root = fileURLToPath(new URL("../..", import.meta.url));
    const env = {
      ...process.env,
      WAB_DATA_DIR: dir,
      WAB_RESTART_DELAY: "1",
      WAB_STABLE_SEC: "2",
      WAB_CHILD_CMD: `node ${childScript}`,
      WAB_ALLOW_REAL_SOCKET: "0",
      MARK: mark,
    };
    const supervisor = spawn("sh", ["scripts/run.sh"], {
      cwd: root,
      env,
      detached: true,
      stdio: "ignore",
    });
    try {
      await waitFor(async () => {
        try {
          return (await readFile(mark, "utf8")).trim().split("\n").length >= 3;
        } catch {
          return false;
        }
      }, 20_000);
      const stamps = (await readFile(mark, "utf8"))
        .trim()
        .split("\n")
        .map((line) => Number(line));
      const gap = (index: number) => (stamps[index + 1] ?? 0) - (stamps[index] ?? 0);
      expect(gap(0)).toBeGreaterThan(3_000);
      expect(gap(1)).toBeGreaterThan(1_500);
      expect(gap(1)).toBeLessThan(3_500);
    } finally {
      stop(supervisor);
    }
  }, 25_000);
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

async function waitFor(check: () => Promise<boolean>, timeoutMs = 15_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("timed out");
}
