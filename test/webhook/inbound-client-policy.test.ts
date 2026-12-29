import { describe, expect, it } from "vitest";

interface PolicyInput {
  addressed_to_bot: boolean;
  chat_type: "private" | "group";
  sender_known?: boolean;
  view_once?: boolean;
  downloaded?: boolean;
}

function decide(input: PolicyInput): "fetch" | "ask" {
  const addressed = input.addressed_to_bot || input.chat_type === "private";
  if (addressed && input.sender_known === true && input.view_once === false) return "fetch";
  return "ask";
}

describe("inbound client policy", () => {
  it("AC52 documents when automatic fetching or owner approval applies", () => {
    expect(
      decide({
        addressed_to_bot: false,
        chat_type: "private",
        sender_known: true,
        view_once: false,
      }),
    ).toBe("fetch");
    expect(
      decide({
        addressed_to_bot: true,
        chat_type: "group",
        sender_known: true,
        view_once: false,
      }),
    ).toBe("fetch");
    expect(
      decide({
        addressed_to_bot: false,
        chat_type: "group",
        sender_known: true,
        view_once: false,
      }),
    ).toBe("ask");
    expect(
      decide({
        addressed_to_bot: true,
        chat_type: "private",
        sender_known: false,
        view_once: false,
      }),
    ).toBe("ask");
    expect(
      decide({
        addressed_to_bot: true,
        chat_type: "private",
        sender_known: true,
        view_once: true,
      }),
    ).toBe("ask");
    expect(
      decide({
        addressed_to_bot: true,
        chat_type: "private",
        downloaded: true,
      }),
    ).toBe("ask");
  });
});
