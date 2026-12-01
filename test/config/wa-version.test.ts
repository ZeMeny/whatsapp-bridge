import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../../src/config/load.js";

function example(): string {
  return readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
}

function withVersion(value: string): string {
  return example().replace(
    "session_dir: accounts/main/auth",
    `session_dir: accounts/main/auth\n  wa_version: ${value}`,
  );
}

describe("account.wa_version", () => {
  it("stays unset in the example and accepts a three-integer tuple", () => {
    expect(parseConfig(example()).account.wa_version).toBeUndefined();
    expect(parseConfig(withVersion("[2, 3000, 1056658690]")).account.wa_version).toEqual([
      2, 3000, 1056658690,
    ]);
  });

  it("rejects a tuple that is not three non-negative integers", () => {
    expect(() => parseConfig(withVersion("[2, 3000]"))).toThrow();
    expect(() => parseConfig(withVersion("[2, 3000, -1]"))).toThrow();
    expect(() => parseConfig(withVersion("[2, 3000, 1.5]"))).toThrow();
    expect(() => parseConfig(withVersion('"2.3000.1056658690"'))).toThrow();
  });
});
