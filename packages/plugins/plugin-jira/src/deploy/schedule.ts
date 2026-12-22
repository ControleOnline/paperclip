/**
 * Time-zone aware cron matching for the deploy jobs (#233).
 *
 * The host evaluates plugin job schedules in UTC and only from the manifest,
 * so the deploy jobs tick every few minutes and each company decides here,
 * from its own cron expression and time zone, whether a slot is due.
 */

interface CronField {
  values: Set<number>;
  any: boolean;
}

export interface CronSpec {
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

const RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(raw: string, [min, max]: [number, number]): CronField {
  const values = new Set<number>();
  for (const part of raw.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`invalid cron step "${part}"`);
    let lo: number;
    let hi: number;
    if (rangePart === "*") {
      lo = min;
      hi = max;
    } else if (rangePart?.includes("-")) {
      const [a, b] = rangePart.split("-");
      lo = Number(a);
      hi = Number(b);
    } else {
      lo = Number(rangePart);
      hi = stepPart === undefined ? lo : max;
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`invalid cron field "${part}"`);
    }
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return { values, any: raw === "*" };
}

/** Parses a 5-field cron expression (minute hour day-of-month month day-of-week). */
export function parseCron(expression: string): CronSpec {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) throw new Error(`cron expression must have 5 fields: "${expression}"`);
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields.map((f, i) => parseField(f, RANGES[i]!));
  // Sunday is both 0 and 7.
  if (dayOfWeek!.values.has(7)) dayOfWeek!.values.add(0);
  return { minute: minute!, hour: hour!, dayOfMonth: dayOfMonth!, month: month!, dayOfWeek: dayOfWeek! };
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

interface WallClock {
  minute: number;
  hour: number;
  day: number;
  month: number;
  weekday: number;
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function wallClock(date: Date, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    weekday: "short",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(date);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return {
    minute: Number(get("minute")),
    hour: Number(get("hour")),
    day: Number(get("day")),
    month: Number(get("month")),
    weekday: WEEKDAYS[get("weekday")] ?? 0,
  };
}

export function matches(spec: CronSpec, date: Date, timeZone: string): boolean {
  const w = wallClock(date, timeZone);
  if (!spec.minute.values.has(w.minute) || !spec.hour.values.has(w.hour) || !spec.month.values.has(w.month)) return false;
  // Standard cron: when both day fields are restricted, either may match.
  const dom = spec.dayOfMonth.values.has(w.day);
  const dow = spec.dayOfWeek.values.has(w.weekday);
  if (spec.dayOfMonth.any && spec.dayOfWeek.any) return true;
  if (spec.dayOfMonth.any) return dow;
  if (spec.dayOfWeek.any) return dom;
  return dom || dow;
}

/**
 * The most recent slot of the schedule at or before `now`, looking back at
 * most `lookbackMinutes`. Null when no slot falls in that window.
 */
export function latestSlot(spec: CronSpec, timeZone: string, now: Date, lookbackMinutes: number): Date | null {
  const start = new Date(now.getTime());
  start.setUTCSeconds(0, 0);
  for (let i = 0; i <= lookbackMinutes; i += 1) {
    const candidate = new Date(start.getTime() - i * 60_000);
    if (matches(spec, candidate, timeZone)) return candidate;
  }
  return null;
}
