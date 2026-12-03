/**
 * Gate around Baileys 7.0.0-rc14 `sendNode`.
 *
 * `messages-send.js` captures `sendNode` by destructuring when the socket is
 * built, so replacing the property later does not see `relayMessage`. The
 * loader rewrites `lib/Socket/socket.js` so the function that every layer
 * closes over checks this gate before `encodeBinaryNode`.
 */

export interface SendNodeFrame {
  tag?: string;
  attrs?: { to?: string; id?: string };
}

export interface SendNodeGate {
  claim: ((frame: SendNodeFrame) => boolean) | null;
}

const SEND_NODE_FN = `const sendNode = (frame) => {
        if (logger.level === 'trace') {
            logger.trace({ xml: binaryNodeToString(frame), msg: 'xml send' });
        }
        const buff = encodeBinaryNode(frame);
        return sendRawMessage(buff);
    };`;

const GATED_SEND_NODE_FN = `const sendNodeGate = { claim: null };
    const sendNode = (frame) => {
        if (frame?.tag === 'message' && sendNodeGate.claim && sendNodeGate.claim(frame) === false) {
            throw new Error('send superseded');
        }
        if (logger.level === 'trace') {
            logger.trace({ xml: binaryNodeToString(frame), msg: 'xml send' });
        }
        const buff = encodeBinaryNode(frame);
        return sendRawMessage(buff);
    };`;

/** True when this frame may be encoded. A message frame whose claim returns false may not. */
export function allowSendFrame(
  frame: SendNodeFrame | undefined,
  claim: ((frame: SendNodeFrame) => boolean) | null,
): boolean {
  if (frame?.tag !== "message" || !claim) return true;
  return claim(frame) !== false;
}

/** Wrap one socket's `sendNode`. The inner function runs only when the frame is allowed. */
export function wrapSendNode<T extends (frame: SendNodeFrame) => unknown>(
  sendNode: T,
  gate: SendNodeGate,
): T {
  return ((frame: SendNodeFrame) => {
    if (!allowSendFrame(frame, gate.claim)) throw new Error("send superseded");
    return sendNode(frame);
  }) as T;
}

/** Rewrite the installed `socket.js` so the closed-over `sendNode` is gated. */
export function patchBaileysSocketSource(source: string): string {
  if (source.includes("const sendNodeGate = { claim: null };")) return source;
  if (!source.includes(SEND_NODE_FN)) {
    throw new Error("baileys sendNode shape changed; refusing to open a socket");
  }
  const replaced = source.replace(SEND_NODE_FN, GATED_SEND_NODE_FN);
  const listed = replaced.replace(
    "sendRawMessage,\n        sendNode,",
    "sendRawMessage,\n        sendNode,\n        sendNodeGate,",
  );
  if (listed === replaced) {
    throw new Error("baileys socket return shape changed; refusing to open a socket");
  }
  const gateAt = listed.indexOf("throw new Error('send superseded')");
  const encodeAt = listed.indexOf("const buff = encodeBinaryNode(frame);", gateAt);
  if (gateAt < 0 || encodeAt < gateAt) {
    throw new Error("baileys sendNode gate is not before encodeBinaryNode");
  }
  return listed;
}
