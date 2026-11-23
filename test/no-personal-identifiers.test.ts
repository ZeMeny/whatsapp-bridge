import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const DENYLIST = "test/personal-identifiers.denylist.txt";

interface Pattern {
  id: string;
  test: (line: string) => boolean;
}

export function loadPatterns(source: string): Pattern[] {
  return source
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((id) => ({ id, test: matcher(id) }));
}

function matcher(id: string): (line: string) => boolean {
  if (/^[a-z]+$/i.test(id)) {
    const word = new RegExp(`\\b${id}\\b`, "i");
    return (line) => word.test(maskAllowed(line));
  }
  if (/^\d{9,}$/.test(id)) {
    const phone = new RegExp(`\\+?${id.split("").join("[\\s\\-]*")}`);
    return (line) => phone.test(line);
  }
  const needle = id.toLowerCase();
  return (line) => line.toLowerCase().includes(needle);
}

function maskAllowed(line: string): string {
  return line.replace(/zemeny/gi, " ").replace(/meny-ai-skills/gi, " ");
}

export function findHits(text: string, patterns: Pattern[]): string[] {
  const hits: string[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    for (const pattern of patterns) {
      if (pattern.test(line)) hits.push(`${index + 1}:${pattern.id}`);
    }
  }
  return hits;
}

describe("personal identifier denylist", () => {
  const patterns = loadPatterns(readFileSync(DENYLIST, "utf8"));

  it("fails a line that contains a denylisted word", () => {
    const sample = patterns[0];
    if (!sample) throw new Error("denylist is empty");
    const hits = findHits(`hello ${sample.id} there`, patterns);
    expect(hits).toEqual([`1:${sample.id}`]);
  });

  it("finds no denylisted identifier in the tracked tree", () => {
    const tracked = execFileSync("git", ["ls-files"], { encoding: "utf8" })
      .split("\n")
      .filter((path) => path.length > 0);
    const forbiddenPaths = tracked.filter(
      (path) => path === "secrets.json" || path === "creds.json" || path.startsWith("accounts/"),
    );
    expect(forbiddenPaths).toEqual([]);
    const hits: string[] = [];
    for (const path of tracked) {
      if (path === DENYLIST) continue;
      const text = readFileSync(path, "utf8");
      for (const hit of findHits(text, patterns)) hits.push(`${path}:${hit}`);
    }
    expect(hits).toEqual([]);
  });
});
