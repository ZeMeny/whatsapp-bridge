import { addDays, parseHourMinute, zonedInstant, zonedParts } from "./time.js";

export interface HebcalItem {
  title?: string;
  date: string;
  category: string;
  yomtov?: boolean;
  memo?: string;
}

export interface HebcalFeed {
  items: HebcalItem[];
}

export interface QuietWindow {
  start: number;
  end: number;
  kind: "shabbat" | "yomtov";
}

export interface QuietState {
  active: boolean;
  kind: string | null;
  sendAllowed: boolean;
  endsAt: string | null;
}

/**
 * Shabbat runs from Friday at `startTime` until that week's havdalah.
 * Yom Tov runs from 12:00 on the eve of a `yomtov: true` day until that day's havdalah.
 * Adjacent stretches are merged. Chanukah and Chol HaMoed have no `yomtov` flag and do not open a window.
 */
export function windowsFromFeed(
  feed: HebcalFeed,
  timeZone: string,
  startTime: string,
): QuietWindow[] {
  const start = parseHourMinute(startTime);
  const havdalahs = feed.items
    .filter((item) => item.category === "havdalah" && item.date.includes("T"))
    .map((item) => {
      const end = Date.parse(item.date);
      const local = zonedParts(end, timeZone);
      return { end, local };
    })
    .filter((item) => !Number.isNaN(item.end));
  const windows: QuietWindow[] = [];
  for (const item of havdalahs) {
    if (item.local.weekday !== "Sat") continue;
    const friday = addDays(item.local.year, item.local.month, item.local.day, -1);
    windows.push({
      start: zonedInstant(
        friday.year,
        friday.month,
        friday.day,
        start.hour,
        start.minute,
        timeZone,
      ),
      end: item.end,
      kind: "shabbat",
    });
  }
  const ordered = [...havdalahs].sort((a, b) => a.end - b.end);
  for (const holiday of feed.items) {
    if (holiday.category !== "holiday" || holiday.yomtov !== true) continue;
    const day = dateOnly(holiday.date);
    if (!day) continue;
    // Havdalah for a two-day Yom Tov, or Yom Tov that runs into Shabbat, is often
    // on a later civil day. Use the next havdalah on or after this day.
    const matching = ordered.find((item) => compareDate(item.local, day) >= 0);
    if (!matching) continue;
    const eve = addDays(day.year, day.month, day.day, -1);
    windows.push({
      start: zonedInstant(eve.year, eve.month, eve.day, start.hour, start.minute, timeZone),
      end: matching.end,
      kind: "yomtov",
    });
  }
  return mergeWindows(windows);
}

export function quietAt(windows: readonly QuietWindow[], nowMs: number): QuietState {
  const covering = windows.find((window) => nowMs >= window.start && nowMs < window.end);
  if (!covering) return { active: false, kind: null, sendAllowed: true, endsAt: null };
  return {
    active: true,
    kind: covering.kind,
    sendAllowed: false,
    endsAt: new Date(covering.end).toISOString(),
  };
}

/**
 * Used when Hebcal cannot be reached and there is no usable cache.
 * Friday 12:00 until Saturday 21:00, Asia/Jerusalem by default. Midweek holidays are not blocked.
 */
const FROM_FRIDAY = ["Fri", "Sat", "Sun", "Mon", "Tue", "Wed", "Thu"];

function weekdayShort(token: string): string {
  const key = token.trim().toLowerCase().slice(0, 3);
  const names: Record<string, string> = {
    sun: "Sun",
    mon: "Mon",
    tue: "Tue",
    wed: "Wed",
    thu: "Thu",
    fri: "Fri",
    sat: "Sat",
  };
  return names[key] ?? "Sat";
}

export function fallbackQuiet(
  nowMs: number,
  timeZone: string,
  startTime: string,
  endTime: string,
  endWeekday = "Sat",
): QuietState {
  const parts = zonedParts(nowMs, timeZone);
  const start = parseHourMinute(startTime);
  const end = parseHourMinute(endTime);
  const startMinutes = start.hour * 60 + start.minute;
  const endMinutes = end.hour * 60 + end.minute;
  const nowMinutes = parts.hour * 60 + parts.minute;
  const nowOffset = FROM_FRIDAY.indexOf(parts.weekday);
  const endOffset = FROM_FRIDAY.indexOf(weekdayShort(endWeekday));
  const onStart =
    nowOffset === 0 && nowMinutes >= startMinutes && (endOffset > 0 || nowMinutes < endMinutes);
  const between = nowOffset > 0 && nowOffset < endOffset;
  const onEnd = nowOffset === endOffset && endOffset > 0 && nowMinutes < endMinutes;
  if (!onStart && !between && !onEnd)
    return { active: false, kind: null, sendAllowed: true, endsAt: null };
  const endDay = addDays(parts.year, parts.month, parts.day, endOffset - nowOffset);
  const ends = zonedInstant(endDay.year, endDay.month, endDay.day, end.hour, end.minute, timeZone);
  return {
    active: true,
    kind: "shabbat",
    sendAllowed: false,
    endsAt: new Date(ends).toISOString(),
  };
}

function compareDate(
  local: { year: number; month: number; day: number },
  day: { year: number; month: number; day: number },
): number {
  if (local.year !== day.year) return local.year - day.year;
  if (local.month !== day.month) return local.month - day.month;
  return local.day - day.day;
}

function dateOnly(value: string): { year: number; month: number; day: number } | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);
  if (!match || !match[1] || !match[2] || !match[3]) return undefined;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

function mergeWindows(windows: QuietWindow[]): QuietWindow[] {
  const sorted = [...windows].sort((a, b) => a.start - b.start);
  const merged: QuietWindow[] = [];
  for (const window of sorted) {
    const last = merged.at(-1);
    if (!last || window.start > last.end) {
      merged.push({ ...window });
      continue;
    }
    last.end = Math.max(last.end, window.end);
    if (window.kind === "yomtov") last.kind = "yomtov";
  }
  return merged;
}
