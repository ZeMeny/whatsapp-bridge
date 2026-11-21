import { readFile, writeFile } from "node:fs/promises";
import type { Clock } from "../clock.js";
import { ensurePrivateFile } from "../permissions.js";
import {
  fallbackQuiet,
  quietAt,
  windowsFromFeed,
  type HebcalFeed,
  type QuietState,
  type QuietWindow,
} from "./window.js";
import { zonedParts } from "./time.js";

export const HEBCAL_USER_AGENT = "whatsapp-bridge/0.1 (ZeMeny; local bot bridge)";
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_MS = 3 * 60 * 60 * 1000;
const CACHE_MAX_MS = 30 * 24 * 60 * 60 * 1000;
const RANGE_DAYS = 12 * 7;

interface CacheFile {
  fetchedAt: number;
  feed: HebcalFeed;
}

/**
 * Hebcal is the time source. A failed refresh keeps a cache up to 30 days old.
 * With no usable cache, Friday 12:00 through Saturday 21:00 is blocked and a midweek holiday is not.
 */
export class HebcalCalendar {
  private windows: QuietWindow[] = [];
  private source: "live" | "cache" | "fallback" = "fallback";
  private fetchedAt: number | undefined;
  private lastAttempt: number | undefined;
  /** End of the range last applied. Past this, a stale live feed uses the Friday fallback. */
  private feedUntil: number | undefined;

  constructor(
    private readonly options: {
      clock: Clock;
      cachePath: string;
      calendarUrl: string;
      geonameid: number;
      timeZone: string;
      startTime: string;
      fallbackEnd: string;
      fallbackWeekday?: string;
      israel?: boolean;
      havdalah?: string;
      fetchImpl: typeof fetch;
      enabled: boolean;
    },
  ) {}

  async load(): Promise<void> {
    if (!this.options.enabled) {
      this.source = "live";
      this.windows = [];
      return;
    }
    await this.refresh();
  }

  async maybeRefresh(): Promise<void> {
    if (!this.options.enabled) return;
    const now = this.options.clock.now();
    if (this.source === "live" && this.fetchedAt !== undefined && now - this.fetchedAt < WEEK_MS)
      return;
    if (
      this.source !== "live" &&
      this.lastAttempt !== undefined &&
      now - this.lastAttempt < RETRY_MS
    ) {
      return;
    }
    await this.refresh();
  }

  stateAt(nowMs: number): QuietState {
    if (!this.options.enabled)
      return { active: false, kind: null, sendAllowed: true, endsAt: null };
    const uncovered =
      this.feedUntil !== undefined && nowMs > this.feedUntil && this.source === "live";
    if (this.source === "fallback" || uncovered) {
      return fallbackQuiet(
        nowMs,
        this.options.timeZone,
        this.options.startTime,
        this.options.fallbackEnd,
        this.options.fallbackWeekday,
      );
    }
    return quietAt(this.windows, nowMs);
  }

  cacheAgeMs(nowMs: number): number | null {
    if (this.fetchedAt === undefined) return null;
    return nowMs - this.fetchedAt;
  }

  sourceName(): "live" | "cache" | "fallback" | "disabled" {
    if (!this.options.enabled) return "disabled";
    return this.source;
  }

  private async refresh(): Promise<void> {
    this.lastAttempt = this.options.clock.now();
    try {
      const feed = await this.fetchFeed();
      this.apply(feed, "live", this.options.clock.now());
      await this.writeCache(feed);
      return;
    } catch {
      const cache = await this.readCache();
      const now = this.options.clock.now();
      if (cache && now - cache.fetchedAt <= CACHE_MAX_MS) {
        this.apply(cache.feed, "cache", cache.fetchedAt);
        return;
      }
      this.windows = [];
      this.source = "fallback";
      this.fetchedAt = undefined;
    }
  }

  private async fetchFeed(): Promise<HebcalFeed> {
    const startMs = this.options.clock.now();
    const endMs = startMs + RANGE_DAYS * 24 * 60 * 60 * 1000;
    this.feedUntil = endMs;
    const url = new URL(this.options.calendarUrl);
    url.searchParams.set("v", "1");
    url.searchParams.set("cfg", "json");
    url.searchParams.set("maj", "on");
    url.searchParams.set("c", "on");
    if ((this.options.havdalah ?? "tzeit") === "tzeit") url.searchParams.set("M", "on");
    if (this.options.israel !== false) url.searchParams.set("i", "on");
    url.searchParams.set("lg", "h");
    url.searchParams.set("geonameid", String(this.options.geonameid));
    url.searchParams.set("start", isoDay(startMs, this.options.timeZone));
    url.searchParams.set("end", isoDay(endMs, this.options.timeZone));
    const response = await this.options.fetchImpl(url, {
      headers: { "user-agent": HEBCAL_USER_AGENT, accept: "application/json" },
    });
    if (!response.ok) throw new Error("Hebcal request failed");
    const body = (await response.json()) as HebcalFeed;
    if (!body || !Array.isArray(body.items)) throw new Error("Hebcal response has no items");
    return body;
  }

  private apply(feed: HebcalFeed, source: "live" | "cache", fetchedAt: number): void {
    this.windows = windowsFromFeed(feed, this.options.timeZone, this.options.startTime);
    this.source = source;
    this.fetchedAt = fetchedAt;
    if (this.feedUntil === undefined) {
      this.feedUntil = fetchedAt + RANGE_DAYS * 24 * 60 * 60 * 1000;
    }
  }

  private async writeCache(feed: HebcalFeed): Promise<void> {
    const payload: CacheFile = { fetchedAt: this.options.clock.now(), feed };
    await writeFile(this.options.cachePath, JSON.stringify(payload));
    await ensurePrivateFile(this.options.cachePath);
  }

  private async readCache(): Promise<CacheFile | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.options.cachePath, "utf8")) as CacheFile;
      if (typeof parsed.fetchedAt !== "number" || !parsed.feed?.items) return undefined;
      return parsed;
    } catch (error) {
      if (isMissing(error)) return undefined;
      return undefined;
    }
  }
}

function isoDay(epochMs: number, timeZone: string): string {
  const parts = zonedParts(epochMs, timeZone);
  const month = String(parts.month).padStart(2, "0");
  const day = String(parts.day).padStart(2, "0");
  return `${parts.year}-${month}-${day}`;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
