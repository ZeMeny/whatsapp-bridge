import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import QRCode from "qrcode";
import { ensurePrivateDir, ensurePrivateFile } from "../permissions.js";

/** How long a pairing QR keeps refreshing before the bridge stops until relink. */
export const QR_WINDOW_MS = 5 * 60 * 1000;

/**
 * In-process account notices. Stage 2 records them here.
 * The webhook dispatcher sends them onward once that stage is wired.
 */
export type AccountNotice =
  | { type: "account.qr_ready"; qrPngPath: string; expiresAt: string }
  | { type: "account.connected" }
  | { type: "account.logged_out" };

export interface QrBegin {
  expiresAt: string;
  /** Set on the first code of a window so the caller can arm a single deadline. */
  arm: boolean;
  delayMs: number;
}

/**
 * One pairing window. The PNG path stays the same while WhatsApp rotates the payload.
 * The window ends five minutes after the first code, or when the account connects.
 */
export class QrWindow {
  private startedAt: number | undefined;
  private stopped = false;

  constructor(
    readonly pngPath: string,
    private readonly windowMs: number,
    private readonly emit: (notice: AccountNotice) => void,
  ) {}

  /**
   * Accept a QR payload at `now`. A stopped or expired window returns undefined
   * and the caller should stop the socket.
   */
  begin(now: number): QrBegin | undefined {
    if (this.stopped) return undefined;
    let arm = false;
    if (this.startedAt === undefined) {
      this.startedAt = now;
      arm = true;
    }
    const expiresAtMs = this.startedAt + this.windowMs;
    if (now >= expiresAtMs) {
      this.stopped = true;
      return undefined;
    }
    return { expiresAt: new Date(expiresAtMs).toISOString(), arm, delayMs: expiresAtMs - now };
  }

  stop(): void {
    this.stopped = true;
  }

  reset(): void {
    this.startedAt = undefined;
    this.stopped = false;
  }

  async publish(qr: string, expiresAt: string): Promise<void> {
    await writeQrPng(this.pngPath, qr);
    this.emit({ type: "account.qr_ready", qrPngPath: this.pngPath, expiresAt });
  }

  async connected(): Promise<void> {
    this.stopped = true;
    await deleteQrPng(this.pngPath);
    this.emit({ type: "account.connected" });
  }

  loggedOut(): void {
    this.emit({ type: "account.logged_out" });
    this.reset();
  }
}

/** Render a QR payload to a mode-600 PNG. The payload is a login secret, so the file is not world-readable. */
export async function writeQrPng(pngPath: string, qr: string): Promise<void> {
  await ensurePrivateDir(dirname(pngPath));
  await QRCode.toFile(pngPath, qr, {
    type: "png",
    errorCorrectionLevel: "M",
    margin: 2,
    width: 512,
  });
  try {
    await ensurePrivateFile(pngPath);
  } catch (error) {
    if (!isMissing(error)) throw error;
  }
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

export async function deleteQrPng(pngPath: string): Promise<void> {
  await rm(pngPath, { force: true });
}
