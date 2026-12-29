import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("inbound retrieval docs", () => {
  it("AC40 documents inbound retrieval configuration and client policy", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const example = readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
    expect(readme).toContain("/v1/media/content");
    expect(readme).toContain("allow_view_once");
    expect(readme).toContain("sender_known");
    expect(readme).toContain("--allow-view-once");
    expect(readme).toContain("view-once");
    expect(example).toContain("max_inbound_bytes");
    expect(example).toContain("inbound_download_timeout_ms");
  });
});
