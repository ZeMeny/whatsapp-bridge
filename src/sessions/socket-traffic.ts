/** `messages.upsert` events since the socket opened. Other types are not counted. */
export interface UpsertCounts {
  notify: number;
  append: number;
}

export interface SocketTrafficSnapshot {
  socketConnectedAt: string | null;
  lastFrameAt: string | null;
  framesSinceConnect: number;
  upsertsSinceConnect: UpsertCounts;
  /** Milliseconds since open, or null when this socket never opened. */
  lifetimeMs: number | null;
}

/**
 * Counts for the socket that is open now.
 * Frames and upserts before {@link SocketTraffic.open} are ignored.
 * {@link SocketTraffic.open} starts a new socket and zeroes the counts.
 */
export class SocketTraffic {
  private openedAtMs: number | undefined;
  private lastFrameMs: number | undefined;
  private frames = 0;
  private notify = 0;
  private append = 0;

  open(nowMs: number): void {
    this.openedAtMs = nowMs;
    this.lastFrameMs = undefined;
    this.frames = 0;
    this.notify = 0;
    this.append = 0;
  }

  clear(): void {
    this.openedAtMs = undefined;
    this.lastFrameMs = undefined;
    this.frames = 0;
    this.notify = 0;
    this.append = 0;
  }

  /** Epoch ms of the newest frame on this socket, if one has arrived. */
  newestFrameMs(): number | undefined {
    return this.lastFrameMs;
  }

  /** One inbound frame. The body is not stored. */
  frame(nowMs: number): void {
    if (this.openedAtMs === undefined) return;
    this.frames += 1;
    this.lastFrameMs = nowMs;
  }

  /** One `messages.upsert`. `notify` and `append` are kept apart. */
  upsert(type: string | undefined): void {
    if (this.openedAtMs === undefined) return;
    if (type === "notify") this.notify += 1;
    else if (type === "append") this.append += 1;
  }

  snapshot(nowMs: number): SocketTrafficSnapshot {
    return {
      socketConnectedAt:
        this.openedAtMs === undefined ? null : new Date(this.openedAtMs).toISOString(),
      lastFrameAt: this.lastFrameMs === undefined ? null : new Date(this.lastFrameMs).toISOString(),
      framesSinceConnect: this.frames,
      upsertsSinceConnect: { notify: this.notify, append: this.append },
      lifetimeMs: this.openedAtMs === undefined ? null : Math.max(0, nowMs - this.openedAtMs),
    };
  }
}
