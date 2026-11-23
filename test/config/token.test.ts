import { describe, expect, it } from "vitest";
import { parseSecrets, resolveApiToken } from "../../src/config/load.js";

const oneKey = { api: {} };
const named = { api: { token_key: "assistant" } };

describe("resolveApiToken", () => {
  it("resolves the only entry, including a historical key name", () => {
    const secrets = parseSecrets(
      JSON.stringify({
        webhooks: {},
        api_tokens: { assistant: "test-token" },
      }),
    );
    expect(resolveApiToken(oneKey, secrets)).toBe("test-token");
  });

  it("uses api.token_key when more than one entry is present", () => {
    const secrets = parseSecrets(
      JSON.stringify({
        webhooks: {},
        api_tokens: { assistant: "chosen", notes: "other" },
      }),
    );
    expect(resolveApiToken(named, secrets)).toBe("chosen");
  });

  it("refuses an empty map", () => {
    const secrets = parseSecrets(JSON.stringify({ webhooks: {}, api_tokens: {} }));
    expect(() => resolveApiToken(oneKey, secrets)).toThrow(/api_tokens is empty/);
  });

  it("refuses a missing selected key", () => {
    const secrets = parseSecrets(JSON.stringify({ webhooks: {}, api_tokens: { notes: "other" } }));
    expect(() => resolveApiToken(named, secrets)).toThrow(/api_tokens is missing key assistant/);
  });

  it("refuses two keys when api.token_key is absent", () => {
    const secrets = parseSecrets(
      JSON.stringify({
        webhooks: {},
        api_tokens: { assistant: "chosen", notes: "other" },
      }),
    );
    expect(() => resolveApiToken(oneKey, secrets)).toThrow(
      /api\.token_key is required when api_tokens has more than one key/,
    );
  });
});
