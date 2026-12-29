import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_INBOUND_DOWNLOAD_TIMEOUT_MS,
  DEFAULT_MAX_INBOUND_BYTES,
  inboundDownloadTimeoutMs,
  maxInboundBytes,
  parseConfig,
} from "../../src/config/load.js";

function example(): string {
  return readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
}

function withMediaKeys(extra: string): string {
  return example().replace("retention_days: 30", `retention_days: 30\n${extra}`);
}

describe("inbound media config", () => {
  it("AC38 loads and validates inbound media configuration", () => {
    const defaults = parseConfig(example());
    expect(defaults.media.max_inbound_bytes).toBeUndefined();
    expect(defaults.media.inbound_download_timeout_ms).toBeUndefined();
    expect(maxInboundBytes(defaults)).toBe(DEFAULT_MAX_INBOUND_BYTES);
    expect(inboundDownloadTimeoutMs(defaults)).toBe(DEFAULT_INBOUND_DOWNLOAD_TIMEOUT_MS);
    expect(DEFAULT_MAX_INBOUND_BYTES).toBe(52428800);
    expect(DEFAULT_INBOUND_DOWNLOAD_TIMEOUT_MS).toBe(120000);

    const configured = parseConfig(
      withMediaKeys("  max_inbound_bytes: 1048576\n  inbound_download_timeout_ms: 45000"),
    );
    expect(configured.media.max_inbound_bytes).toBe(1048576);
    expect(configured.media.inbound_download_timeout_ms).toBe(45000);
    expect(maxInboundBytes(configured)).toBe(1048576);
    expect(inboundDownloadTimeoutMs(configured)).toBe(45000);

    expect(() => parseConfig(withMediaKeys("  max_inbound_bytes: 0"))).toThrow();
    expect(() => parseConfig(withMediaKeys("  max_inbound_bytes: -1"))).toThrow();
    expect(() => parseConfig(withMediaKeys("  max_inbound_bytes: 1.5"))).toThrow();
    expect(() => parseConfig(withMediaKeys("  inbound_download_timeout_ms: 0"))).toThrow();
    expect(() => parseConfig(withMediaKeys("  inbound_download_timeout_ms: -5"))).toThrow();
    expect(() => parseConfig(withMediaKeys("  inbound_download_timeout_ms: 1.2"))).toThrow();
    expect(() => parseConfig(withMediaKeys("  inbound_download_timeout_ms: 2147483648"))).toThrow();

    const atTimerMax = parseConfig(withMediaKeys("  inbound_download_timeout_ms: 2147483647"));
    expect(atTimerMax.media.inbound_download_timeout_ms).toBe(2147483647);
  });
});
