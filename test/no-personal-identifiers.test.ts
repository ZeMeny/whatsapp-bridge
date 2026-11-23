import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** Letters-only patterns are whole words. The `# phone` tag is the digit entry. */
type PatternKind = "word" | "phone" | "substring";

interface Pattern {
  id: string;
  kind: PatternKind;
}

export interface IdentifierHit {
  path: string;
  line: number;
  patternId: string;
}

const DENYLIST = "test/personal-identifiers.denylist.txt";
const LOGIN_WRAPPERS = ["ZeMeny", "meny-ai-skills"];

export function loadPatterns(source: string): Pattern[] {
  const patterns: Pattern[] = [];
  for (const rawLine of source.split(/\r?\n/)) {
    const comment = rawLine.match(/#(.*)$/)?.[1] ?? "";
    const id = rawLine.replace(/#.*$/, "").trim();
    if (!id) continue;
    const kind: PatternKind = /\bphone\b/.test(comment)
      ? "phone"
      : /^[A-Za-z]+$/.test(id)
        ? "word"
        : "substring";
    patterns.push({ id, kind });
  }
  return patterns;
}

export function scanContent(
  path: string,
  text: string,
  patterns: readonly Pattern[],
): IdentifierHit[] {
  const hits: IdentifierHit[] = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const pattern of patterns) {
      if (matchesLine(line, pattern)) {
        hits.push({ path, line: index + 1, patternId: pattern.id });
      }
    }
  });
  return hits;
}

/** `secrets.json`, `creds.json`, or any tracked path under `accounts/`. */
export function forbiddenPath(path: string): string | undefined {
  const parts = path.split("/");
  const base = parts.at(-1) ?? path;
  if (base === "secrets.json" || base === "creds.json") return base;
  if (parts.includes("accounts")) return "accounts/";
  return undefined;
}

function matchesLine(line: string, pattern: Pattern): boolean {
  if (pattern.kind === "word") return wordSpans(line, pattern.id).length > 0;
  if (pattern.kind === "phone") return phoneMatches(line, pattern.id);
  return line.toLowerCase().includes(pattern.id.toLowerCase());
}

function wordSpans(line: string, word: string): { start: number; end: number }[] {
  const expression = new RegExp(`(?<![A-Za-z])${escapeRegExp(word)}(?![A-Za-z])`, "gi");
  const spans: { start: number; end: number }[] = [];
  for (const match of line.matchAll(expression)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (insideLoginWrapper(line, start, end)) continue;
    spans.push({ start, end });
  }
  return spans;
}

function insideLoginWrapper(line: string, start: number, end: number): boolean {
  const lower = line.toLowerCase();
  for (const wrapper of LOGIN_WRAPPERS) {
    const needle = wrapper.toLowerCase();
    let from = 0;
    while (from < lower.length) {
      const at = lower.indexOf(needle, from);
      if (at < 0) break;
      if (start >= at && end <= at + needle.length) return true;
      from = at + 1;
    }
  }
  return false;
}

/**
 * The phone digits, with spaces or hyphens between them and at most one leading "+".
 * A digit glued to either end is a different number.
 */
function phoneMatches(line: string, digits: string): boolean {
  for (let start = 0; start < line.length; start += 1) {
    if (phoneAt(line, start, digits)) return true;
  }
  return false;
}

function phoneAt(line: string, start: number, digits: string): boolean {
  let index = start;
  if (line[index] === "+") index += 1;
  if (start > 0 && isDigit(line[start - 1] ?? "")) return false;
  let seen = 0;
  while (seen < digits.length && index < line.length) {
    const char = line[index] ?? "";
    if (char === digits[seen]) {
      seen += 1;
      index += 1;
      continue;
    }
    if (seen > 0 && (char === " " || char === "-")) {
      index += 1;
      continue;
    }
    return false;
  }
  if (seen !== digits.length) return false;
  return !(index < line.length && isDigit(line[index] ?? ""));
}

function isDigit(char: string): boolean {
  return char >= "0" && char <= "9";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function trackedFiles(): string[] {
  const output = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" });
  return output.split("\0").filter((path) => path.length > 0);
}

describe("personal identifiers", () => {
  const patterns = loadPatterns(
    readFileSync(new URL("./personal-identifiers.denylist.txt", import.meta.url), "utf8"),
  );

  it("finds no denylist pattern and no secret or auth path in tracked files", () => {
    const hits: IdentifierHit[] = [];
    for (const path of trackedFiles()) {
      const rule = forbiddenPath(path);
      if (rule) hits.push({ path, line: 1, patternId: rule });
      if (path === DENYLIST) continue;
      hits.push(...scanContent(path, readFileSync(path, "utf8"), patterns));
    }
    expect(hits).toEqual([]);
  });

  it("fails an in-memory string that contains one denylist pattern", () => {
    const pattern = patterns.find((item) => item.kind === "word");
    expect(pattern).toBeDefined();
    if (!pattern) return;
    expect(scanContent("memory.txt", `hello ${pattern.id} there`, patterns)).toEqual([
      { path: "memory.txt", line: 1, patternId: pattern.id },
    ]);
    expect(scanContent("memory.txt", `${pattern.id}bot`, patterns)).toEqual([]);
    expect(scanContent("memory.txt", "ZeMeny maintains meny-ai-skills", patterns)).toEqual([]);

    const phone = patterns.find((item) => item.kind === "phone");
    expect(phone).toBeDefined();
    if (!phone) return;
    const separated = `+${phone.id.slice(0, 3)} ${phone.id.slice(3, 5)}-${phone.id.slice(5)}`;
    expect(scanContent("memory.txt", separated, patterns)).toEqual([
      { path: "memory.txt", line: 1, patternId: phone.id },
    ]);
    expect(forbiddenPath("accounts/main/auth/creds.json")).toBe("creds.json");
    expect(forbiddenPath("secrets.example.json")).toBeUndefined();
  });

  it("matches a Latin substring pattern without regard to case", () => {
    const pattern = patterns.find((item) => item.kind === "substring" && /[A-Za-z]/.test(item.id));
    expect(pattern).toBeDefined();
    if (!pattern) return;
    expect(scanContent("memory.txt", pattern.id.toUpperCase(), patterns)).toEqual([
      { path: "memory.txt", line: 1, patternId: pattern.id },
    ]);
  });
});
