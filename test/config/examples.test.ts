import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseConfig, parseSecrets } from "../../src/config/load.js";

describe("committed examples", () => {
  it("uses placeholder account, phone, webhook, and city id", () => {
    const config = parseConfig(
      readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8"),
    );
    const secrets = parseSecrets(
      readFileSync(new URL("../../secrets.example.json", import.meta.url), "utf8"),
    );
    expect(config.account.name).toBe("main");
    expect(config.account.phone).toBe("+972500000000");
    expect(config.account.session_dir).toBe("accounts/main/auth");
    expect(config.timezone).toBe("UTC");
    expect(config.shabbat.source.geonameid).toBe(0);
    expect(config.routing.default).toBe("assistant");
    expect(config.routing.chats).toEqual([]);
    expect(config.chat_aliases).toEqual({});
    expect(Object.keys(secrets.webhooks)).toEqual(["assistant"]);
    expect(secrets.webhooks.assistant?.url).toBe("https://example.invalid/webhook/assistant");
    expect(secrets.api_tokens.assistant).toBe("replace-me");
  });

  it("AC28 documents file sending in README and example config", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const example = readFileSync(new URL("../../config.example.yaml", import.meta.url), "utf8");
    expect(readme).toContain("/v1/send-file");
    expect(readme).toContain("wab send --chat");
    expect(readme).toContain("--file");
    expect(readme).toContain("media_path");
    expect(example).toContain("max_outbound_bytes");
    expect(example).toContain("media_send_timeout_ms");
  });
});
