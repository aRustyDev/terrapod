import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { nextOccurrence, validateSchedule } from '../src/cron.ts';
const ms = (iso) => Date.parse(iso);
test('fixed daily hour follows local time across spring gap', () => {
  assert.equal(nextOccurrence('0 2 * * *', 'America/New_York', ms('2026-03-07T07:00:00Z')), ms('2026-03-08T07:00:00Z'));
  assert.equal(nextOccurrence('0 2 * * *', 'America/New_York', ms('2026-03-08T07:00:00Z')), ms('2026-03-09T06:00:00Z'));
});
test('fall back includes both UTC occurrences', () => {
  const first = ms('2026-11-01T05:30:00Z'), second = ms('2026-11-01T06:30:00Z');
  assert.equal(nextOccurrence('30 1 * * *', 'America/New_York', ms('2026-11-01T04:00:00Z')), first);
  assert.equal(nextOccurrence('30 1 * * *', 'America/New_York', first), second);
});
test('validates cron, timezone, and minimum interval', () => {
  assert.doesNotThrow(() => validateSchedule('*/5 * * * *', 'UTC'));
  assert.throws(() => validateSchedule('* * * * *', 'UTC'));
  assert.throws(() => validateSchedule('0 0 * * * *', 'UTC'));
  assert.throws(() => validateSchedule('0 0 * * *', 'Not/AZone'));
});
test('day of month and weekday use cron OR semantics', () => {
  assert.equal(nextOccurrence('0 0 1 * 1', 'UTC', ms('2026-12-01T00:00:00Z')), ms('2026-12-07T00:00:00Z'));
});
test('supports fractional-hour zone offsets', () => {
  assert.equal(nextOccurrence('0 9 * * *', 'Asia/Kathmandu', ms('2026-12-01T00:00:00Z')), ms('2026-12-01T03:15:00Z'));
});
