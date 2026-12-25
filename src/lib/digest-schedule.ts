/** When a reviewer wants to receive their digest. */
export interface DigestSchedule {
  /** Hour of the day in `timeZone`, from 0 to 23. */
  hour: number;
  /** The reviewer's local date of the last scheduled run. */
  lastRunOn: string | null;
  timeZone: string;
}

/** Tells whether the runtime knows an IANA time zone. */
export function isTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Reads the weekday, date, and hour a moment has in a time zone. */
function localMoment(now: Date, timeZone: string) {
  const parts = new Map(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      weekday: "short",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(now)
      .map(({ type, value }) => [type, value]),
  );
  return {
    date: `${parts.get("year")}-${parts.get("month")}-${parts.get("day")}`,
    hour: Number(parts.get("hour")),
    weekend: ["Sat", "Sun"].includes(parts.get("weekday") ?? ""),
  };
}

/**
 * Returns the reviewer's local date when a digest is due, or null.
 *
 * A digest goes out once per weekday. One whose hour was missed, because the
 * server was down for example, is still due later the same day.
 */
export function dueDigestDate(schedule: DigestSchedule, now: Date) {
  const local = localMoment(now, schedule.timeZone);
  if (local.weekend || local.hour < schedule.hour) return null;
  return schedule.lastRunOn === local.date ? null : local.date;
}
