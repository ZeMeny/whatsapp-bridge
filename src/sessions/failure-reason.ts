import { TransportError } from "./client.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Boom status, or a numeric `statusCode` on the error itself. */
export function disconnectCode(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;
  if (isRecord(error.output) && typeof error.output.statusCode === "number") {
    return error.output.statusCode;
  }
  if (typeof error.statusCode === "number") return error.statusCode;
  return undefined;
}

const FAILURE_REASON_MAX = 200;
const TRANSIENT_STATUS = new Set([408, 428]);

function isDigitChar(char: string): boolean {
  return char >= "0" && char <= "9";
}

function isPhoneSeparator(char: string): boolean {
  return char === " " || char === "-" || char === "(" || char === ")" || char === ".";
}

function looksLikeDate(span: string): boolean {
  return (
    /^\+?\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(span) || /^\d{1,2}[-/.]\d{1,2}[-/.]\d{4}$/.test(span)
  );
}

/** Replace phone-shaped spans, including spaces, dashes, and parentheses. */
function redactPhones(value: string): string {
  let out = "";
  let index = 0;
  while (index < value.length) {
    const char = value[index] ?? "";
    const prev = index > 0 ? (value[index - 1] ?? "") : "";
    const next = value[index + 1] ?? "";
    const starts =
      (char === "+" && isDigitChar(next)) ||
      (char === "(" && isDigitChar(next)) ||
      (isDigitChar(char) && !isDigitChar(prev));
    if (!starts) {
      out += char;
      index += 1;
      continue;
    }
    let end = char === "+" ? index + 1 : index;
    let digits = 0;
    while (end < value.length) {
      const current = value[end] ?? "";
      if (isDigitChar(current)) {
        digits += 1;
        end += 1;
        continue;
      }
      if (isPhoneSeparator(current)) {
        let look = end + 1;
        while (look < value.length && isPhoneSeparator(value[look] ?? "")) look += 1;
        if (isDigitChar(value[look] ?? "")) {
          end = look;
          continue;
        }
      }
      break;
    }
    while (end > index && !isDigitChar(value[end - 1] ?? "")) end -= 1;
    const span = value.slice(index, end);
    if (digits >= 7 && !looksLikeDate(span)) {
      out += "[redacted]";
      index = end;
      continue;
    }
    out += span;
    index = Math.max(end, index + 1);
  }
  return out;
}

/** Drop phone numbers, JIDs, stanza bodies, and long tokens from a log string. */
export function redactLogText(value: string): string {
  const withoutBodies = value.replace(
    /<(body|conversation)\b[^>]*>[\s\S]*?<\/\1>/gi,
    "<$1>[redacted]</$1>",
  );
  const withoutJids = withoutBodies.replace(
    /[0-9A-Za-z._:-]+@(?:s\.whatsapp\.net|c\.us|g\.us|lid|newsletter|broadcast)/g,
    "[jid]",
  );
  return redactPhones(withoutJids).replace(/\b[A-Za-z0-9+/]{40,}={0,2}\b/g, "[redacted]");
}

/**
 * Outbox failure text. The status code stays at the front.
 * Phone numbers, JIDs, stanza bodies, and a long outbound body are removed.
 * A short body is not spliced out of the Baileys sentence.
 */
export function failureReason(
  error: unknown,
  fallback: string,
  secrets: readonly (string | undefined)[],
): string {
  const code = disconnectCode(error);
  let text = error instanceof Error && error.message.trim() !== "" ? error.message : fallback;
  for (const secret of secrets) {
    const trimmed = secret?.trim() ?? "";
    if (trimmed.length < 8) continue;
    text = text.split(trimmed).join("[redacted]");
  }
  text = redactLogText(text)
    .replace(/[ \t]+/g, " ")
    .trim();
  if (text === "") text = fallback;
  if (code === undefined) return text.slice(0, FAILURE_REASON_MAX);
  const prefix = `(${code}) `;
  return prefix + text.slice(0, Math.max(0, FAILURE_REASON_MAX - prefix.length));
}

/**
 * 408, 428, connection closed, or not connected.
 * These are safe to retry only when `sendMessage` has not been called.
 */
export function isTransientConnectionFailure(error: unknown): boolean {
  const code = disconnectCode(error);
  if (code !== undefined) return TRANSIENT_STATUS.has(code);
  if (error instanceof TransportError && error.code === "not_connected") return true;
  const message = error instanceof Error ? error.message : "";
  if (/\((408|428)\)/.test(message)) return true;
  if (/connection closed/i.test(message)) return true;
  if (/not connected/i.test(message)) return true;
  return false;
}

/**
 * The outbox timer won before the message stanza was written.
 * Safe to retry once. The message text is the same as a post-send timeout;
 * the class is the signal, not the wording.
 */
export class BeforeSendNodeError extends Error {
  constructor(message = "send timed out") {
    super(message);
    this.name = "BeforeSendNodeError";
  }
}

/**
 * `send` rejected before the message stanza was written.
 * `not_connected` is that case. {@link BeforeSendNodeError} is a hang or a
 * rejection after `send` was entered but before sendNode. A later failure
 * once the stanza may have gone out is not this case.
 */
export function failedBeforeSend(error: unknown): boolean {
  if (error instanceof BeforeSendNodeError) return true;
  return error instanceof TransportError && error.code === "not_connected";
}
