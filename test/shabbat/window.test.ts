import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HebcalCalendar, HEBCAL_USER_AGENT } from "../../src/shabbat/hebcal.js";
import {
  fallbackQuiet,
  quietAt,
  windowsFromFeed,
  type HebcalFeed,
} from "../../src/shabbat/window.js";
import { ManualClock } from "../../src/clock.js";
import { join } from "node:path";
import { cleanupDirs, tempDir } from "../helpers.js";
import { afterEach } from "vitest";

afterEach(cleanupDirs);

const zone = "Asia/Jerusalem";

function feed(name: string): HebcalFeed {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/hebcal/${name}.json`, import.meta.url), "utf8"),
  ) as HebcalFeed;
}

describe("Shabbat and Yom Tov windows", () => {
  it("blocks Friday at 12:01 through havdalah and not a Monday", () => {
    const windows = windowsFromFeed(feed("november-2026"), zone, "12:00");
    const friday = Date.parse("2026-11-20T12:01:00+02:00");
    const before = Date.parse("2026-11-20T11:00:00+02:00");
    const afterCandles = Date.parse("2026-11-20T16:30:00+02:00");
    const havdalah = Date.parse("2026-11-21T17:17:00+02:00");
    const monday = Date.parse("2026-11-23T09:00:00+02:00");
    expect(quietAt(windows, friday).active).toBe(true);
    expect(quietAt(windows, before).active).toBe(false);
    expect(quietAt(windows, afterCandles).active).toBe(true);
    expect(quietAt(windows, havdalah).active).toBe(false);
    expect(quietAt(windows, monday).active).toBe(false);
  });

  it("keeps Rosh Hashana closed from Friday noon until havdalah on the next civil day", () => {
    const windows = windowsFromFeed(feed("rosh-hashana-5788"), zone, "12:00");
    expect(quietAt(windows, Date.parse("2027-10-01T12:01:00+03:00")).active).toBe(true);
    expect(quietAt(windows, Date.parse("2027-10-01T18:30:00+03:00")).active).toBe(true);
    expect(quietAt(windows, Date.parse("2027-10-02T11:00:00+03:00")).active).toBe(true);
    expect(quietAt(windows, Date.parse("2027-10-03T18:59:00+03:00")).active).toBe(true);
    expect(quietAt(windows, Date.parse("2027-10-03T19:00:00+03:00")).active).toBe(false);
    expect(quietAt(windows, Date.parse("2027-10-01T11:00:00+03:00")).active).toBe(false);
  });

  it("blocks the eve of Pesach and not Chol HaMoed or Chanukah", () => {
    const pesach = windowsFromFeed(feed("pesach-5787"), zone, "12:00");
    expect(quietAt(pesach, Date.parse("2027-04-21T12:00:00+03:00")).active).toBe(true);
    expect(quietAt(pesach, Date.parse("2027-04-22T19:53:00+03:00")).active).toBe(false);
    expect(quietAt(pesach, Date.parse("2027-04-23T10:00:00+03:00")).active).toBe(false);
    const chanukah = windowsFromFeed(feed("chanukah-5787"), zone, "12:00");
    expect(quietAt(chanukah, Date.parse("2026-12-06T12:00:00+02:00")).active).toBe(false);
    expect(chanukah).toEqual([]);
  });

  it("honours a later fallback end weekday", () => {
    const sundayMorning = fallbackQuiet(
      Date.parse("2026-11-22T10:00:00+02:00"),
      zone,
      "12:00",
      "21:00",
      "sun",
    );
    const sundayNight = fallbackQuiet(
      Date.parse("2026-11-22T21:00:00+02:00"),
      zone,
      "12:00",
      "21:00",
      "sun",
    );
    expect(sundayMorning.active).toBe(true);
    expect(sundayNight.active).toBe(false);
  });

  it("falls back to Friday 12:00 through Saturday 21:00 when there is no feed", () => {
    const friday = fallbackQuiet(Date.parse("2026-11-20T12:01:00+02:00"), zone, "12:00", "21:00");
    const saturdayNight = fallbackQuiet(
      Date.parse("2026-11-21T21:01:00+02:00"),
      zone,
      "12:00",
      "21:00",
    );
    const wednesday = fallbackQuiet(
      Date.parse("2027-04-21T13:00:00+03:00"),
      zone,
      "12:00",
      "21:00",
    );
    expect(friday.active).toBe(true);
    expect(saturdayNight.active).toBe(false);
    expect(wednesday.active).toBe(false);
  });

  it("sends an identifying user agent, uses a fresh cache, and drops a cache older than 30 days", async () => {
    const dir = await tempDir();
    const calls: { url: string; agent: string | null }[] = [];
    const clock = new ManualClock(Date.parse("2026-11-18T10:00:00+02:00"));
    const calendar = new HebcalCalendar({
      clock,
      cachePath: join(dir, "shabbat-cache.json"),
      calendarUrl: "https://www.hebcal.com/hebcal",
      geonameid: 900000001,
      timeZone: zone,
      startTime: "12:00",
      fallbackEnd: "21:00",
      enabled: true,
      fetchImpl: (async (input: string | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        calls.push({ url: String(input), agent: headers.get("user-agent") });
        return new Response(JSON.stringify(feed("november-2026")), { status: 200 });
      }) as typeof fetch,
    });
    await calendar.load();
    expect(HEBCAL_USER_AGENT).toBe("whatsapp-bridge/0.1");
    expect(calls[0]?.agent).toBe(HEBCAL_USER_AGENT);
    expect(calls[0]?.url).toContain("geonameid=900000001");
    expect(calendar.stateAt(Date.parse("2026-11-20T12:01:00+02:00")).active).toBe(true);
    const pastFeed = calendar.stateAt(Date.parse("2027-02-12T12:01:00+02:00"));
    expect(pastFeed.active).toBe(true);
    await calendar.maybeRefresh();
    expect(calls).toHaveLength(1);
    clock.advance(8 * 24 * 60 * 60 * 1000);
    await calendar.maybeRefresh();
    expect(calls).toHaveLength(2);

    const failing = new HebcalCalendar({
      clock: new ManualClock(Date.parse("2027-04-21T13:00:00+03:00")),
      cachePath: join(dir, "missing.json"),
      calendarUrl: "https://www.hebcal.com/hebcal",
      geonameid: 900000001,
      timeZone: zone,
      startTime: "12:00",
      fallbackEnd: "21:00",
      enabled: true,
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as typeof fetch,
    });
    await failing.load();
    expect(failing.sourceName()).toBe("fallback");
    expect(failing.stateAt(Date.parse("2027-04-21T13:00:00+03:00")).active).toBe(false);
    expect(failing.stateAt(Date.parse("2026-11-20T12:01:00+02:00")).active).toBe(true);

    const freshCache = join(dir, "fresh.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(
      freshCache,
      JSON.stringify({
        fetchedAt: Date.parse("2027-04-11T13:00:00+03:00"),
        feed: feed("pesach-5787"),
      }),
    );
    const cached = new HebcalCalendar({
      clock: new ManualClock(Date.parse("2027-04-21T13:00:00+03:00")),
      cachePath: freshCache,
      calendarUrl: "https://www.hebcal.com/hebcal",
      geonameid: 900000001,
      timeZone: zone,
      startTime: "12:00",
      fallbackEnd: "21:00",
      enabled: true,
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as typeof fetch,
    });
    await cached.load();
    expect(cached.sourceName()).toBe("cache");
    expect(cached.stateAt(Date.parse("2027-04-21T13:00:00+03:00")).active).toBe(true);

    const staleCache = join(dir, "stale.json");
    await writeFile(
      staleCache,
      JSON.stringify({
        fetchedAt: Date.parse("2027-03-01T13:00:00+02:00"),
        feed: feed("pesach-5787"),
      }),
    );
    const stale = new HebcalCalendar({
      clock: new ManualClock(Date.parse("2027-04-21T13:00:00+03:00")),
      cachePath: staleCache,
      calendarUrl: "https://www.hebcal.com/hebcal",
      geonameid: 900000001,
      timeZone: zone,
      startTime: "12:00",
      fallbackEnd: "21:00",
      enabled: true,
      fetchImpl: (async () => {
        throw new Error("offline");
      }) as typeof fetch,
    });
    await stale.load();
    expect(stale.sourceName()).toBe("fallback");
    expect(stale.stateAt(Date.parse("2027-04-21T13:00:00+03:00")).active).toBe(false);
  });
});
