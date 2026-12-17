/**
 * Baileys ERROR and the server ack code, without opening a socket.
 */

import { proto } from "baileys";
import { describe, expect, it } from "vitest";
import { BaileysDeliverySignals } from "../../src/sessions/baileys.js";
import type { ReceiptKind } from "../../src/sessions/client.js";

const ID = "3EB0BF3A81E7F7A5898A21";

function signals(): {
  box: BaileysDeliverySignals;
  acks: { id: string; error?: string }[];
  receipts: { id: string; kind: ReceiptKind }[];
} {
  const acks: { id: string; error?: string }[] = [];
  const receipts: { id: string; kind: ReceiptKind }[] = [];
  const box = new BaileysDeliverySignals({
    ack: (ack) => acks.push(ack),
    receipt: (receipt) => receipts.push(receipt),
  });
  return { box, acks, receipts };
}

describe("Baileys delivery signals", () => {
  it.each(["error-first", "code-first"] as const)("emits ack error 479 when %s", async (order) => {
    const { box, acks } = signals();
    const error = () => box.statusUpdate(ID, proto.WebMessageInfo.Status.ERROR ?? 0);
    const code = () => box.serverAck(ID, "479");
    if (order === "error-first") {
      error();
      code();
    } else {
      code();
      error();
    }
    await Promise.resolve();
    expect(acks).toEqual([{ id: ID, error: "479" }]);
  });

  it("still emits a lone ERROR update", async () => {
    const { box, acks } = signals();
    box.statusUpdate(ID, proto.WebMessageInfo.Status.ERROR ?? 0);
    await Promise.resolve();
    expect(acks).toEqual([{ id: ID, error: "ERROR" }]);
  });

  it("maps receipt statuses and a participant receipt", () => {
    const { box, receipts } = signals();
    const status = proto.WebMessageInfo.Status;
    box.statusUpdate("server", status.SERVER_ACK ?? 2);
    box.statusUpdate("delivery", status.DELIVERY_ACK ?? 3);
    box.statusUpdate("read", status.READ ?? 4);
    box.statusUpdate("played", status.PLAYED ?? 5);
    box.statusUpdate("pending", status.PENDING ?? 1);
    box.participantReceipt("person");
    expect(receipts).toEqual([
      { id: "server", kind: "server_ack" },
      { id: "delivery", kind: "delivery" },
      { id: "read", kind: "read" },
      { id: "played", kind: "read" },
      { id: "person", kind: "participant" },
    ]);
  });
});
