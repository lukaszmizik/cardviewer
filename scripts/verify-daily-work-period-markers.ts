import assert from 'node:assert/strict'
import test from 'node:test'
import { continuedDailyRestChains } from '../src/analysis/analyzeDriverActivities.ts'
import { assessDailyDrivingTime } from '../src/analysis/dailyDrivingTime.ts'
import { buildDailyRestChain } from '../src/analysis/dailyRestChain.ts'
import { assessDailyWorkPeriodMarkers } from '../src/analysis/dailyWorkPeriodMarkers.ts'
import { classifyRestCandidates } from '../src/analysis/restCandidates.ts'
import { findRestIntervals } from '../src/analysis/restIntervals.ts'
import { buildComplianceReview } from '../src/components/complianceReview.ts'
import type { DailyDrivingPeriod } from '../src/analysis/dailyDrivingTime.ts'
import type { Activity, ActivityKind, Location, VehicleUse } from '../src/types/tacho.ts'

const HOUR = 60 * 60 * 1000
const MINUTE = 60 * 1000
const START = Date.parse('2024-09-29T23:24:00.000Z')

function activity(id: string, kind: ActivityKind, startUtc: number, endUtc: number): Activity {
  return { id, kind, startUtc, endUtc, durationMinutes: Math.round((endUtc - startUtc) / MINUTE), slot: 1 }
}

function marker(id: string, recordType: Location['recordType'], recordedAtUtc: number): Location {
  return { id, recordedAtUtc, label: id, recordType }
}

function period(startUtc: number, endUtc: number | null, extra: Partial<DailyDrivingPeriod> = {}): DailyDrivingPeriod {
  return {
    startUtc,
    endUtc,
    drivingMs: 2 * HOUR,
    drivingSpanMs: null,
    openingRest: { startUtc: startUtc - 11 * HOUR, endUtc: startUtc, sourceActivityIds: ['open'] },
    closingRest: endUtc == null ? null : { startUtc: endUtc, endUtc: endUtc + 8 * HOUR, sourceActivityIds: ['close'] },
    result: 'up_to_9h',
    extensionNote: null,
    uncertainties: [],
    drivingSourceActivityIds: ['drive'],
    boundaryAlternatives: [],
    closed: endUtc != null,
    ...extra,
  }
}

function assess(input: {
  periods: DailyDrivingPeriod[]
  activities: Activity[]
  locations?: Location[]
  cardInsertions?: { fromUtc: number; toUtc: number }[]
  recordEndUtc?: number | null
  vehicleUses?: VehicleUse[]
}) {
  return assessDailyWorkPeriodMarkers({
    periods: input.periods,
    activities: input.activities,
    locations: input.locations ?? [],
    cardInsertions: input.cardInsertions,
    recordEndUtc: input.recordEndUtc,
    vehicleUses: input.vehicleUses,
  })
}

test('správný START a END nevytvoří nález', () => {
  const shiftStart = START
  const shiftEnd = START + 8 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('end', 'end_country', shiftEnd),
    ],
  })
  assert.deepEqual(findings, [])
})

test('chybějící START', () => {
  const shiftStart = START
  const shiftEnd = START + 8 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [marker('end', 'end_country', shiftEnd)],
  })
  assert.equal(findings.length, 1)
  assert.equal(findings[0]?.issue, 'missing_start_country')
  assert.equal(findings[0]?.atUtc, shiftStart)
  assert.equal(findings[0]?.shiftStartUtc, shiftStart)
  assert.equal(findings[0]?.shiftEndUtc, shiftEnd)
  assert.deepEqual(findings[0]?.evidence.activityIds, ['drive'])
})

test('chybějící END', () => {
  const shiftStart = START
  const shiftEnd = START + 8 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [marker('start', 'start_country', shiftStart)],
  })
  assert.equal(findings.length, 1)
  assert.equal(findings[0]?.issue, 'missing_end_country')
  assert.equal(findings[0]?.atUtc, shiftEnd)
  assert.equal(findings[0]?.shiftEndUtc, shiftEnd)
})

test('více značek START v jedné směně nezaloží další směnu', () => {
  const shiftStart = START
  const shiftEnd = START + 8 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start-1', 'start_country', shiftStart),
      marker('start-2', 'start_country', shiftStart + 2 * HOUR),
      marker('start-3', 'start_country', shiftStart + 4 * HOUR),
      marker('end', 'end_country', shiftEnd),
    ],
  })
  assert.deepEqual(findings, [])
})

test('opakované vložení karty během směny nezaloží další směnu', () => {
  const shiftStart = START
  const shiftEnd = START + 8 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart + HOUR, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('end', 'end_country', shiftEnd),
    ],
    cardInsertions: [
      { fromUtc: shiftStart, toUtc: shiftStart + 3 * HOUR },
      { fromUtc: shiftStart + 4 * HOUR, toUtc: shiftEnd },
    ],
  })
  assert.deepEqual(findings, [])
})

test('směna před kratším denním odpočinkem se stále kontroluje', () => {
  const shiftStart = START
  const shiftEnd = START + 6 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [],
  })
  assert.deepEqual(
    findings.map((item) => item.issue),
    ['missing_start_country', 'missing_end_country'],
  )
  assert.equal(findings[0]?.shiftEndUtc, shiftEnd)
  assert.equal(findings[1]?.atUtc, shiftEnd)
})

test('neúplná historie a otevřená směna vrací nejistotu', () => {
  const shiftStart = START
  const open = assess({
    periods: [
      period(shiftStart, null, {
        closed: false,
        endUtc: null,
        uncertainties: ['closing_rest_missing'],
        closingRest: null,
      }),
    ],
    activities: [activity('drive', 'driving', shiftStart, shiftStart + 2 * HOUR)],
    locations: [marker('start', 'start_country', shiftStart)],
    recordEndUtc: shiftStart + 2 * HOUR,
  })
  assert.deepEqual(open.map((item) => item.issue), ['uncertain_end_country'])
  assert.equal(open[0]?.shiftEndUtc, null)

  const incomplete = assess({
    periods: [
      period(shiftStart, shiftStart + 10 * HOUR, {
        closed: false,
        result: 'insufficient_data',
        uncertainties: ['unknown_interval'],
      }),
    ],
    activities: [
      activity('drive', 'driving', shiftStart, shiftStart + 2 * HOUR),
      activity('gap', 'unknown', shiftStart + 2 * HOUR, shiftStart + 4 * HOUR),
    ],
    locations: [marker('late', 'start_country', shiftStart + 4 * HOUR)],
    recordEndUtc: shiftStart + 4 * HOUR,
  })
  assert.deepEqual(incomplete.map((item) => item.issue), ['uncertain_start_country', 'uncertain_end_country'])
  assert.equal(incomplete.some((item) => item.issue.startsWith('missing_') || item.issue.endsWith('timing_uncertain')), false)
})

test('GNSS ani přechod hranice nenahradí START a END', () => {
  const shiftStart = START
  const shiftEnd = START + 8 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('gnss', 'gps', shiftStart),
      marker('border', 'border_crossing', shiftEnd),
    ],
  })
  assert.deepEqual(
    findings.map((item) => item.issue),
    ['missing_start_country', 'missing_end_country'],
  )
  assert.deepEqual(findings[0]?.evidence.disregardedLocationIds, ['gnss', 'border'])
  assert.deepEqual(findings[1]?.evidence.disregardedLocationIds, ['gnss', 'border'])
  assert.deepEqual(findings[0]?.evidence.locationIds, [])
})

test('časová razítka zůstávají v UTC', () => {
  const shiftStart = Date.parse('2024-09-29T23:24:00.000Z')
  const shiftEnd = Date.parse('2024-09-30T07:24:00.000Z')
  assert.equal(shiftStart, 1727652240000)
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [],
  })
  assert.equal(findings[0]?.atUtc, 1727652240000)
  assert.equal(findings[0]?.shiftStartUtc, 1727652240000)
  assert.equal(findings[1]?.atUtc, shiftEnd)
  assert.equal(new Date(findings[0]!.atUtc).toISOString(), '2024-09-29T23:24:00.000Z')
})

test('řetězec s zkráceným odpočinkem 9 h předá směnu ke kontrole značek', () => {
  const restEnd = START + 11 * HOUR
  const firstEnd = restEnd + 4 * HOUR
  const secondOpen = firstEnd + 9 * HOUR
  const secondDriveEnd = secondOpen + 4 * HOUR
  const secondRest = restEnd + 25 * HOUR
  const activities = [
    activity('open', 'rest', START, restEnd),
    activity('drive-1', 'driving', restEnd, firstEnd),
    activity('short', 'rest', firstEnd, secondOpen),
    activity('drive-2', 'driving', secondOpen, secondDriveEnd),
    activity('close', 'rest', secondRest, secondRest + 11 * HOUR),
  ]
  const candidates = classifyRestCandidates(findRestIntervals(activities))
  const recordEndUtc = secondRest + 11 * HOUR
  const chain = buildDailyRestChain(restEnd, candidates, [], recordEndUtc)
  const periods = assessDailyDrivingTime({ activities, candidates, chains: [chain] })
  const findings = assessDailyWorkPeriodMarkers({ periods, activities, locations: [], recordEndUtc })
  assert.equal(periods.length, 2)
  assert.equal(findings.filter((item) => item.shiftStartUtc === restEnd).length, 2)
  assert.equal(findings.filter((item) => item.shiftStartUtc === secondOpen).length, 2)
  assert.equal(findings.every((item) => item.issue === 'missing_start_country' || item.issue === 'missing_end_country'), true)
})

const DAY = Date.parse('2024-09-29T00:00:00.000Z')

test('START přesně na začátku práce a END přesně na konci práce', () => {
  const shiftStart = DAY + 6 * HOUR
  const shiftEnd = DAY + 18 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('end', 'end_country', shiftEnd),
    ],
  })
  assert.deepEqual(findings, [])
})

test('START čtyři hodiny po začátku práce není prokázané porušení', () => {
  const shiftStart = DAY + 6 * HOUR
  const shiftEnd = DAY + 18 * HOUR
  const markedAt = DAY + 10 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('late-start', 'start_country', markedAt),
      marker('end', 'end_country', shiftEnd),
    ],
  })
  assert.deepEqual(findings.map((item) => item.issue), ['start_country_timing_uncertain'])
  assert.equal(findings[0]?.atUtc, markedAt)
  assert.equal(findings[0]?.shiftStartUtc, shiftStart)
  assert.equal(findings[0]?.shiftEndUtc, shiftEnd)
  assert.equal(findings[0]?.issue === 'missing_start_country', false)
})

test('END v téže minutě jako konec kontroly, ale s jinými sekundami, není prokázané chybění', () => {
  const shiftStart = DAY + 6 * HOUR
  const shiftEnd = DAY + 18 * HOUR
  const markedAt = shiftEnd + 36 * 1000
  assert.equal(new Date(shiftEnd).toISOString(), '2024-09-29T18:00:00.000Z')
  assert.equal(new Date(markedAt).toISOString(), '2024-09-29T18:00:36.000Z')
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('end-seconds', 'end_country', markedAt),
    ],
  })
  assert.deepEqual(findings.map((item) => item.issue), ['end_country_assignment_uncertain'])
  assert.equal(findings[0]?.atUtc, markedAt)
  assert.equal(findings[0]?.shiftEndUtc, shiftEnd)
  assert.equal(findings[0]?.issue === 'missing_end_country', false)
  assert.deepEqual(findings[0]?.evidence.locationIds, ['start', 'end-seconds'])
})

test('END v další minutě ani později téhož dne se k hranici nepáruje', () => {
  const shiftStart = DAY + 6 * HOUR
  const shiftEnd = DAY + 18 * HOUR
  const nextMinute = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('next-minute', 'end_country', shiftEnd + 60 * 1000),
    ],
  })
  assert.deepEqual(nextMinute.map((item) => item.issue), ['missing_end_country'])
  assert.equal(nextMinute[0]?.atUtc, shiftEnd)

  const laterSameDay = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('later', 'end_country', shiftEnd + 2 * HOUR),
    ],
  })
  assert.deepEqual(laterSameDay.map((item) => item.issue), ['missing_end_country'])
})

test('END pár sekund po hranici, která sama má sekundy, zůstává chybějící', () => {
  const shiftStart = DAY + 6 * HOUR + 10 * 1000
  const shiftEnd = DAY + 18 * HOUR + 10 * 1000
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('end', 'end_country', shiftEnd + 36 * 1000),
    ],
  })
  assert.deepEqual(findings.map((item) => item.issue), ['missing_end_country'])
  assert.equal(findings[0]?.shiftEndUtc, shiftEnd)
})

test('END šest hodin před koncem práce není prokázané porušení', () => {
  const shiftStart = DAY + 6 * HOUR
  const shiftEnd = DAY + 18 * HOUR
  const markedAt = DAY + 12 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('early-end', 'end_country', markedAt),
    ],
  })
  assert.deepEqual(findings.map((item) => item.issue), ['end_country_timing_uncertain'])
  assert.equal(findings[0]?.atUtc, markedAt)
  assert.equal(findings[0]?.shiftEndUtc, shiftEnd)
  assert.equal(findings[0]?.issue === 'missing_end_country', false)
})

test('správný START a další START během směny nevytvoří druhý nález', () => {
  const shiftStart = DAY + 6 * HOUR
  const shiftEnd = DAY + 18 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [activity('drive', 'driving', shiftStart, shiftEnd)],
    locations: [
      marker('start', 'start_country', shiftStart),
      marker('again', 'start_country', shiftStart + 4 * HOUR),
      marker('end', 'end_country', shiftEnd),
    ],
  })
  assert.deepEqual(findings, [])
})

test('8 h odpočinku uvnitř jednoho DailyDrivingPeriod směnu nerozdělí', () => {
  const firstStart = DAY + 6 * HOUR
  const firstEnd = DAY + 16 * HOUR
  const secondStart = firstEnd + 8 * HOUR
  const secondEnd = secondStart + 8 * HOUR
  const findings = assess({
    periods: [period(firstStart, secondEnd)],
    activities: [
      activity('drive-1', 'driving', firstStart, firstEnd),
      activity('short-rest', 'rest', firstEnd, secondStart),
      activity('drive-2', 'driving', secondStart, secondEnd),
    ],
    locations: [
      marker('start-1', 'start_country', firstStart),
      marker('start-2', 'start_country', secondStart),
      marker('end-2', 'end_country', secondEnd),
    ],
  })
  assert.equal(findings.length, 0)
})

const JULY25 = Date.parse('2023-07-25T00:00:00.000Z')
const INSERT_HU = Date.parse('2023-07-25T07:43:27.000Z')
const FIRST_DRIVE = Date.parse('2023-07-25T07:55:00.000Z')
const USE_END_HU = Date.parse('2023-07-25T16:00:23.000Z')

function calculatedPeriods(activities: Activity[]): DailyDrivingPeriod[] {
  const intervals = findRestIntervals(activities)
  const candidates = classifyRestCandidates(intervals)
  const unknown = activities
    .filter((item) => item.kind === 'unknown')
    .map((item) => ({ startUtc: item.startUtc, endUtc: item.endUtc }))
  const recordEndUtc = activities.reduce((end, item) => Math.max(end, item.endUtc), 0)
  const anchor = candidates
    .filter((candidate) => candidate.established && candidate.durationMs >= 11 * HOUR)
    .filter((candidate) => !unknown.some((gap) => gap.startUtc < candidate.endUtc && candidate.startUtc < gap.endUtc))
    .sort((left, right) => left.endUtc - right.endUtc)[0]?.endUtc
  assert.ok(anchor)
  const chain = buildDailyRestChain(anchor, candidates, unknown, recordEndUtc, activities)
  const chains = continuedDailyRestChains(chain, candidates, unknown, recordEndUtc, activities)
  return assessDailyDrivingTime({ activities, candidates, chains })
}

function hungaryShift(options: { withStart: boolean; useFromUtc: number; useToUtc: number; activities: Activity[] }) {
  const locations: Location[] = [
    {
      id: 'end-hu',
      recordedAtUtc: USE_END_HU,
      label: 'HU',
      recordType: 'end_country',
      countryCode: 'HU',
      entryType: 1,
    },
  ]
  if (options.withStart) {
    locations.unshift({
      id: 'start-hu',
      recordedAtUtc: INSERT_HU,
      label: 'HU',
      recordType: 'start_country',
      countryCode: 'HU',
      entryType: 0,
    })
  }
  const vehicleUses: VehicleUse[] = [{
    registration: 'HU1',
    fromUtc: options.useFromUtc,
    toUtc: options.useToUtc,
  }]
  const periods = calculatedPeriods(options.activities)
  const findings = assessDailyWorkPeriodMarkers({
    periods,
    activities: options.activities,
    locations,
    vehicleUses,
    recordEndUtc: options.activities.reduce((end, item) => Math.max(end, item.endUtc), 0),
  })
  const review = buildComplianceReview({
    activities: options.activities,
    nowUtc: options.activities.reduce((end, item) => Math.max(end, item.endUtc), 0) + HOUR,
    clockMode: 'utc',
    period: { mode: 'history' },
    locations,
    vehicleUses,
  })
  return { periods, findings, review }
}

test('značka na začátku stejného použití vozidla patří k následující směně', () => {
  const restStart = FIRST_DRIVE - (11 * HOUR + 55 * MINUTE)
  const shiftEnd = Date.parse('2023-07-25T16:00:00.000Z')
  const activities = [
    activity('rest-open', 'rest', restStart, FIRST_DRIVE),
    activity('drive', 'driving', FIRST_DRIVE, shiftEnd),
    activity('rest-close', 'rest', shiftEnd, shiftEnd + 11 * HOUR),
  ]
  const opened = findRestIntervals(activities).find((interval) => interval.sourceActivityIds.includes('rest-open'))
  assert.equal(opened?.startUtc, restStart)
  assert.equal(opened?.endUtc, FIRST_DRIVE)
  assert.equal(opened?.durationMs, FIRST_DRIVE - restStart)

  const checked = hungaryShift({
    withStart: true,
    useFromUtc: INSERT_HU,
    useToUtc: USE_END_HU,
    activities,
  })
  const shift = checked.periods.find((item) => item.startUtc === FIRST_DRIVE)
  assert.ok(shift)
  assert.equal(shift.endUtc, shiftEnd)
  assert.equal(shift.openingRest?.startUtc, restStart)
  assert.equal(shift.openingRest?.endUtc, FIRST_DRIVE)
  assert.equal(shift.openingRest.endUtc - shift.openingRest.startUtc, FIRST_DRIVE - restStart)
  assert.equal(shift.drivingMs, shiftEnd - FIRST_DRIVE)
  assert.equal(new Date(INSERT_HU).toISOString(), '2023-07-25T07:43:27.000Z')
  assert.equal(new Date(FIRST_DRIVE).toISOString(), '2023-07-25T07:55:00.000Z')
  assert.equal(JULY25 < INSERT_HU && INSERT_HU < FIRST_DRIVE, true)
  assert.equal(checked.findings.some((item) => item.issue === 'missing_start_country'), false)
  assert.equal(checked.review.findings.some((item) => item.title === 'Chybí výchozí země'), false)
})

test('bez značky výchozí země hlášení zůstane', () => {
  const restStart = FIRST_DRIVE - (11 * HOUR + 55 * MINUTE)
  const shiftEnd = Date.parse('2023-07-25T16:00:00.000Z')
  const activities = [
    activity('rest-open', 'rest', restStart, FIRST_DRIVE),
    activity('drive', 'driving', FIRST_DRIVE, shiftEnd),
    activity('rest-close', 'rest', shiftEnd, shiftEnd + 11 * HOUR),
  ]
  const checked = hungaryShift({
    withStart: false,
    useFromUtc: INSERT_HU,
    useToUtc: USE_END_HU,
    activities,
  })
  assert.equal(checked.findings.some((item) => item.issue === 'missing_start_country' && item.shiftStartUtc === FIRST_DRIVE), true)
  assert.equal(checked.review.findings.some((item) => item.title === 'Chybí výchozí země'), true)
})

test('značka mimo začátek použití vozidla se k pozdější směně nepřiřadí', () => {
  const restStart = FIRST_DRIVE - (11 * HOUR + 55 * MINUTE)
  const shiftEnd = Date.parse('2023-07-25T16:00:00.000Z')
  const activities = [
    activity('rest-open', 'rest', restStart, FIRST_DRIVE),
    activity('drive', 'driving', FIRST_DRIVE, shiftEnd),
    activity('rest-close', 'rest', shiftEnd, shiftEnd + 11 * HOUR),
  ]
  const checked = hungaryShift({
    withStart: true,
    useFromUtc: FIRST_DRIVE,
    useToUtc: USE_END_HU,
    activities,
  })
  assert.equal(checked.findings.some((item) => item.issue === 'missing_start_country' && item.shiftStartUtc === FIRST_DRIVE), true)
})

test('značku přiřazenou předchozí směně nelze použít u další', () => {
  const restStart = FIRST_DRIVE - (11 * HOUR + 55 * MINUTE)
  const firstEnd = Date.parse('2023-07-25T12:00:00.000Z')
  const secondStart = firstEnd + 11 * HOUR
  const secondEnd = secondStart + 4 * HOUR
  const activities = [
    activity('rest-open', 'rest', restStart, FIRST_DRIVE),
    activity('drive-1', 'driving', FIRST_DRIVE, firstEnd),
    activity('rest-between', 'rest', firstEnd, secondStart),
    activity('drive-2', 'driving', secondStart, secondEnd),
    activity('rest-close', 'rest', secondEnd, secondEnd + 11 * HOUR),
  ]
  const checked = hungaryShift({
    withStart: true,
    useFromUtc: INSERT_HU,
    useToUtc: secondEnd + HOUR,
    activities,
  })
  const first = checked.periods.find((item) => item.startUtc === FIRST_DRIVE)
  const second = checked.periods.find((item) => item.startUtc === secondStart)
  assert.ok(first)
  assert.ok(second)
  assert.equal(first.openingRest?.endUtc, FIRST_DRIVE)
  assert.equal(first.openingRest.endUtc - (first.openingRest.startUtc ?? 0), FIRST_DRIVE - restStart)
  assert.equal(checked.findings.some((item) => item.issue === 'missing_start_country' && item.shiftStartUtc === FIRST_DRIVE), false)
  assert.equal(checked.findings.some((item) => item.issue === 'missing_start_country' && item.shiftStartUtc === secondStart), true)
  assert.equal(checked.review.findings.some((item) => item.title === 'Chybí výchozí země' && item.startUtc === secondStart), true)
  assert.equal(checked.review.findings.some((item) => item.title === 'Chybí výchozí země' && item.startUtc === FIRST_DRIVE), false)
})

test('mezera v činnostech značku k následující směně nepřiřadí', () => {
  const shiftStart = FIRST_DRIVE
  const shiftEnd = shiftStart + 8 * HOUR
  const findings = assess({
    periods: [period(shiftStart, shiftEnd)],
    activities: [
      activity('rest', 'rest', shiftStart - 2 * HOUR, shiftStart - 5 * MINUTE),
      activity('drive', 'driving', shiftStart, shiftEnd),
    ],
    locations: [{
      id: 'start-hu',
      recordedAtUtc: INSERT_HU,
      label: 'HU',
      recordType: 'start_country',
      countryCode: 'HU',
      entryType: 0,
    }],
    vehicleUses: [{ registration: 'HU1', fromUtc: INSERT_HU, toUtc: shiftEnd }],
  })
  assert.equal(findings.some((item) => item.issue === 'missing_start_country' && item.shiftStartUtc === shiftStart), true)
})

const WORK_JULY26 = Date.parse('2023-07-26T10:20:00.000Z')
const REST_JULY26 = Date.parse('2023-07-26T15:00:00.000Z')
const USE_FROM_JULY26 = Date.parse('2023-07-26T10:19:16.000Z')
const USE_TO_JULY26 = Date.parse('2023-07-26T15:01:43.000Z')

function july26Activities(): Activity[] {
  const driveFrom = Date.parse('2023-07-26T11:00:00.000Z')
  return [
    activity('rest-open', 'rest', WORK_JULY26 - 12 * HOUR, WORK_JULY26),
    activity('other', 'work', WORK_JULY26, driveFrom),
    activity('drive', 'driving', driveFrom, REST_JULY26),
    activity('rest-close', 'rest', REST_JULY26, REST_JULY26 + 12 * HOUR),
  ]
}

function july26Place(
  id: string,
  recordType: 'start_country' | 'end_country',
  recordedAtUtc: number,
): Location {
  return {
    id,
    recordedAtUtc,
    label: 'HU',
    recordType,
    countryCode: 'HU',
    entryType: recordType === 'start_country' ? 0 : 1,
  }
}

function july26Shift(locations: Location[], vehicleUses: VehicleUse[]) {
  const activities = july26Activities()
  const periods = calculatedPeriods(activities)
  const recordEndUtc = activities.reduce((end, item) => Math.max(end, item.endUtc), 0)
  const findings = assessDailyWorkPeriodMarkers({
    periods,
    activities,
    locations,
    vehicleUses,
    recordEndUtc,
  })
  const review = buildComplianceReview({
    activities,
    nowUtc: recordEndUtc + HOUR,
    clockMode: 'utc',
    period: { mode: 'history' },
    locations,
    vehicleUses,
  })
  const shift = periods.find((item) => item.startUtc === WORK_JULY26)
  return { activities, periods, findings, review, shift }
}

function assertProvenMissingEnd(checked: ReturnType<typeof july26Shift>) {
  assert.equal(
    checked.findings.some((item) => item.issue === 'missing_end_country' && item.shiftEndUtc === REST_JULY26),
    true,
  )
  const review = checked.review.findings.find((item) => item.title === 'Chybí cílová země' && item.startUtc === WORK_JULY26)
  assert.ok(review)
  assert.equal(review.reviewStatus, 'proven')
  assert.equal(review.endUtc, REST_JULY26)
}

test('cílová země na konci stejného použití vozidla patří ke končící směně', () => {
  const activities = july26Activities()
  const closing = findRestIntervals(activities).find((interval) => interval.sourceActivityIds.includes('rest-close'))
  assert.equal(closing?.startUtc, REST_JULY26)
  assert.equal(closing?.endUtc, REST_JULY26 + 12 * HOUR)

  const endMarker = july26Place('end-hu', 'end_country', USE_TO_JULY26)
  const checked = july26Shift(
    [july26Place('start-hu', 'start_country', USE_FROM_JULY26), endMarker],
    [{ registration: 'HU1', fromUtc: USE_FROM_JULY26, toUtc: USE_TO_JULY26 }],
  )
  assert.ok(checked.shift)
  assert.equal(checked.shift.endUtc, REST_JULY26)
  assert.equal(checked.shift.closingRest?.startUtc, REST_JULY26)
  assert.equal(checked.shift.closingRest.endUtc - checked.shift.closingRest.startUtc, 12 * HOUR)
  assert.equal(new Date(checked.shift.endUtc).toISOString(), '2023-07-26T15:00:00.000Z')
  assert.equal(new Date(endMarker.recordedAtUtc).toISOString(), '2023-07-26T15:01:43.000Z')
  assert.equal(checked.findings.some((item) => item.issue === 'missing_end_country'), false)
  assert.equal(checked.findings.some((item) => item.issue === 'end_country_assignment_uncertain'), false)
  assert.equal(
    checked.review.findings.some((item) => item.title === 'Chybí cílová země' || item.title === 'Cílová země vyžaduje ověření'),
    false,
  )
  assert.equal(checked.review.findings.some((item) => item.technicalText.includes('end-hu')), false)
})

test('bez značky cílové země hlášení zůstane', () => {
  const checked = july26Shift(
    [july26Place('start-hu', 'start_country', USE_FROM_JULY26)],
    [{ registration: 'HU1', fromUtc: USE_FROM_JULY26, toUtc: USE_TO_JULY26 }],
  )
  assert.equal(checked.shift?.endUtc, REST_JULY26)
  assertProvenMissingEnd(checked)
})

test('samotná výchozí země cílovou zemi nenahradí', () => {
  const checked = july26Shift(
    [
      july26Place('start-hu', 'start_country', USE_FROM_JULY26),
      july26Place('start-at-end', 'start_country', USE_TO_JULY26),
    ],
    [{ registration: 'HU1', fromUtc: USE_FROM_JULY26, toUtc: USE_TO_JULY26 }],
  )
  assert.equal(checked.shift?.closingRest?.startUtc, REST_JULY26)
  assert.equal(new Date(USE_TO_JULY26).toISOString(), '2023-07-26T15:01:43.000Z')
  assertProvenMissingEnd(checked)
})

test('konec jiného použití vozidla cílovou zemi nedoloží', () => {
  const checked = july26Shift(
    [
      july26Place('start-hu', 'start_country', USE_FROM_JULY26),
      july26Place('end-other', 'end_country', USE_TO_JULY26),
    ],
    [
      { registration: 'HU1', fromUtc: USE_FROM_JULY26, toUtc: Date.parse('2023-07-26T16:00:00.000Z') },
      { registration: 'OTHER', fromUtc: Date.parse('2023-07-26T15:00:30.000Z'), toUtc: USE_TO_JULY26 },
    ],
  )
  assert.equal(checked.shift?.endUtc, REST_JULY26)
  assert.equal(checked.shift?.closingRest?.startUtc, REST_JULY26)
  assert.equal(new Date(USE_TO_JULY26).toISOString(), '2023-07-26T15:01:43.000Z')
  assertProvenMissingEnd(checked)
})
