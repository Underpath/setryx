// Calendar maths in a named time zone (an IANA name like "Europe/Madrid"),
// for code that runs where the person's clock isn't the machine's, such as
// the server answering an AI agent. Without a zone, everything is the
// machine's local time, which is what the app on a device wants.

const parts = (ms: number, tz: string) => {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
  const o: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(ms))) if (p.type !== 'literal') o[p.type] = Number(p.value);
  return o as { year: number; month: number; day: number; hour: number; minute: number; second: number };
};

/** Whether this is a time zone name the runtime knows. */
export function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * A Date whose local fields (getDate, getDay, getHours…) read as the wall clock in `tz`
 * at that moment. Only for reading the date and weekday off it; it is not the same instant.
 */
export function wallClock(d: Date, tz: string): Date {
  const p = parts(d.getTime(), tz);
  return new Date(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** The real moment at which `tz`'s wall clock read the local fields of `wall` (the reverse of wallClock). */
export function fromWallClock(wall: Date, tz: string): Date {
  const asUtc = Date.UTC(wall.getFullYear(), wall.getMonth(), wall.getDate(), wall.getHours(), wall.getMinutes(), wall.getSeconds());
  const offsetAt = (ms: number) => {
    const p = parts(ms, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  };
  let t = asUtc - offsetAt(asUtc);
  t = asUtc - offsetAt(t); // once more, in case the first guess fell on the other side of a clock change
  return new Date(t);
}
