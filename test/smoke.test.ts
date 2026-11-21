import { describe, expect, it } from "vitest";
import { bridgeName, bridgeReady } from "../src/index.js";

describe("smoke", () => {
  it("loads the bridge module", () => {
    expect(bridgeName).toBe("whatsapp-bridge");
    expect(bridgeReady()).toBe(true);
  });
});
