import assert from 'node:assert/strict'
import test from 'node:test'
import { clockParts, DEFAULT_CLOCK_MODE, formatClockDate, weekStartMs } from '../src/lib/clock.ts'
import type { VehicleUse } from '../src/types/tacho.ts'
import { bestDailyDistance } from '../src/utils/weekDistance.ts'

function vehicleUse(fromIso: string, toIso: string, kilometers: number): VehicleUse {
  return {
    registration: 'TEST',
    fromUtc: Date.parse(fromIso),
    toUtc: Date.parse(toIso),
    kilometers,
  }
}

/** Použití vozidla z týdne 22.–28. 2. 2021. Kilometry jsou rozdíl počítadla, bez státní poznámky. */
const FEBRUARY_2021_WEEK: VehicleUse[] = [
  vehicleUse('2021-02-22T03:25:40Z', '2021-02-22T16:41:34Z', 275),
  vehicleUse('2021-02-23T03:33:11Z', '2021-02-23T23:59:59Z', 275),
  vehicleUse('2021-02-24T00:00:00Z', '2021-02-24T03:30:29Z', 0),
  vehicleUse('2021-02-26T03:26:04Z', '2021-02-26T23:59:59Z', 274),
  vehicleUse('2021-02-27T00:00:00Z', '2021-02-27T23:59:59Z', 278),
  vehicleUse('2021-02-28T00:00:00Z', '2021-02-28T20:04:24Z', 279),
]

test('výchozí režim aplikace je UTC', () => {
  assert.equal(DEFAULT_CLOCK_MODE, 'utc')
})

test('týden 22.–28. 2. 2021 v UTC má v záhlaví neděli 28. 2. a 279 km', () => {
  const weekStart = weekStartMs(Date.parse('2021-02-24T12:00:00.000Z'), 'utc')
  assert.equal(new Date(weekStart).toISOString(), '2021-02-22T00:00:00.000Z')
  const record = bestDailyDistance(FEBRUARY_2021_WEEK, weekStart, DEFAULT_CLOCK_MODE)
  assert.ok(record)
  const parts = clockParts(record.dayStartMs, 'utc')
  assert.equal(parts.weekday, 0)
  assert.equal(parts.day, 28)
  assert.equal(parts.month, 2)
  assert.equal(parts.year, 2021)
  assert.equal(record.kilometers, 279)
  assert.equal(new Date(record.dayStartMs).toISOString(), '2021-02-28T00:00:00.000Z')
  assert.equal(formatClockDate(record.dayStartMs, 'utc'), '28.02.2021')
  assert.equal(`${formatClockDate(record.dayStartMs, 'utc')} · ${record.kilometers} km`, '28.02.2021 · 279 km')
})
