/** Five-field calendar cron, evaluated in an IANA time zone. */
type Field = { values: Set<number>; wildcard: boolean };
type Cron = { minute: Field; hour: Field; day: Field; month: Field; weekday: Field };

function field(input: string, min: number, max: number, sunday = false): Field {
  const values = new Set<number>();
  const wildcard = input === '*';
  for (const part of input.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error('Invalid cron field');
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (!Number.isSafeInteger(step) || step < 1) throw new Error('Invalid cron step');
    let start: number, end: number;
    if (m[1] === '*') { start = min; end = max; }
    else if (m[1].includes('-')) { [start, end] = m[1].split('-').map(Number); }
    else { start = Number(m[1]); end = m[2] === undefined ? start : max; }
    if (start < min || end > max || start > end) throw new Error('Cron field out of range');
    for (let n = start; n <= end; n += step) values.add(sunday && n === 7 ? 0 : n);
  }
  return { values, wildcard };
}

export function parseCron(expression: string): Cron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron must have five fields');
  const cron = { minute: field(parts[0], 0, 59), hour: field(parts[1], 0, 23), day: field(parts[2], 1, 31), month: field(parts[3], 1, 12), weekday: field(parts[4], 0, 7, true) };
  const minutes = [...cron.minute.values].sort((a, b) => a - b);
  for (let i = 1; i < minutes.length; i++) if (minutes[i] - minutes[i - 1] < 5) throw new Error('Schedules must be at least five minutes apart');
  if (minutes.length > 1 && 60 - minutes[minutes.length - 1] + minutes[0] < 5 && cron.hour.values.size > 1) throw new Error('Schedules must be at least five minutes apart');
  return cron;
}

function formatter(timezone: string): Intl.DateTimeFormat {
  try { return new Intl.DateTimeFormat('en-US-u-ca-gregory-nu-latn', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }); }
  catch { throw new Error('Invalid IANA timezone'); }
}
export function validateSchedule(expression: string, timezone: string): void { parseCron(expression); formatter(timezone); }
function localMinute(fmt: Intl.DateTimeFormat, t: number): number {
  const p: Record<string, number> = {};
  for (const part of fmt.formatToParts(t)) if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}
function matchesDateHour(cron: Cron, local: number): boolean {
  const d = new Date(local);
  const day = cron.day.values.has(d.getUTCDate()), weekday = cron.weekday.values.has(d.getUTCDay());
  const dateMatches = cron.day.wildcard ? weekday : cron.weekday.wildcard ? day : day || weekday;
  return cron.hour.values.has(d.getUTCHours()) && cron.month.values.has(d.getUTCMonth() + 1) && dateMatches;
}
function matches(cron: Cron, local: number): boolean {
  return cron.minute.values.has(new Date(local).getUTCMinutes()) && matchesDateHour(cron, local);
}
/** Return the first UTC millisecond occurrence strictly after `after`. */
export function nextOccurrence(expression: string, timezone: string, after: number): number | null {
  const cron = parseCron(expression), fmt = formatter(timezone);
  let base = Math.floor(after / 60000) * 60000;
  let localBase = localMinute(fmt, base);
  const end = base + 8 * 366 * 24 * 60 * 60000;
  // Probe one-hour blocks. In a constant-offset block local wall time advances
  // linearly, avoiding a costly Intl conversion for every intervening minute.
  while (base < end) {
    const boundary = base + 60 * 60000;
    const localEnd = localMinute(fmt, boundary);
    if (localEnd - localBase === boundary - base) {
      for (const minute of [...cron.minute.values].sort((a, b) => ((a - new Date(localBase + 60000).getUTCMinutes() + 60) % 60) - ((b - new Date(localBase + 60000).getUTCMinutes() + 60) % 60))) {
        const first = localBase + 60000;
        const delta = (minute - new Date(first).getUTCMinutes() + 60) % 60;
        const local = first + delta * 60000;
        if (matchesDateHour(cron, local)) return base + (delta + 1) * 60000;
      }
    } else {
      // Resolve transitions minute by minute, including both repeated instants.
      let previous = localBase;
      for (let n = 1; n <= 60; n++) {
        const t = base + n * 60000, local = localMinute(fmt, t);
        if (matches(cron, local)) return t;
        if (local > previous + 60000 && local - previous <= 4 * 3600000) {
          for (let missing = previous + 60000; missing < local; missing += 60000) if (matches(cron, missing)) return t;
        }
        previous = local;
      }
    }
    base = boundary; localBase = localEnd;
  }
  return null;
}
