import assert from 'node:assert/strict'
import test from 'node:test'
import {
  clusterShortSegments,
  layoutMarks,
  mergeCrewIntervals,
  modeLanes,
  clampDayPan,
  panAfterScale,
  panFromPointer,
  stepPanInertia,
  velocityFromPanSamples,
  scaleToWindow,
  spanPercent,
  windowToScale,
  type AxisEvent,
} from '../src/lib/activityChartLayout.ts'
import type { ParsedActivity } from '../src/workWeekTxtParser.ts'

function activity(partial: Partial<ParsedActivity> & Pick<ParsedActivity, 'startMs' | 'endMs'>): ParsedActivity {
  return {
    type: 'řízení',
    durationMinutes: 1,
    ...partial,
  }
}

test('měřítko drží střed výřezu a krajní hodnoty dne', () => {
  assert.equal(scaleToWindow(0), 1440)
  assert.equal(scaleToWindow(100), 4)
  assert.equal(windowToScale(1440), 0)
  assert.equal(panAfterScale(600, 240, 120), 660)
  assert.equal(panAfterScale(0, 240, 1440), 0)
})

test('tažení a posuvník drží stejný výřez i oba okraje dne', () => {
  assert.equal(panFromPointer(600, 100, 200, 240), 480)
  assert.equal(clampDayPan(480, 240), 480)
  assert.equal(panFromPointer(10, 100, 200, 240), 0)
  assert.equal(panFromPointer(1200, -100, 200, 240), 1200)
})

test('dojezd čte rychlost z posledních 90 ms a zastavená ruka zůstane', () => {
  assert.equal(velocityFromPanSamples([
    { t: 0, pan: 100 },
    { t: 1000, pan: 400 },
    { t: 1040, pan: 402 },
  ]), 0.05)
  assert.equal(velocityFromPanSamples([
    { t: 1000, pan: 400 },
    { t: 1040, pan: 402 },
    { t: 1300, pan: 402 },
  ]), 0)
  assert.equal(velocityFromPanSamples([
    { t: 1000, pan: 10 },
    { t: 1010, pan: 30 },
  ]), 0)
})

test('dojezd zpomaluje a na kraji dne se zastaví bez odrazu', () => {
  const step = stepPanInertia(100, 0.05, 16, 240)
  assert.ok(step.velocity > 0 && step.velocity < 0.05)
  assert.ok(step.position > 100)
  assert.equal(step.stopped, false)
  const edge = stepPanInertia(1200, 1, 16, 240)
  assert.equal(edge.position, 1200)
  assert.equal(edge.stopped, true)
  assert.ok(edge.velocity > 0)
})

test('minutový úsek ve výřezu zůstane viditelný', () => {
  const span = spanPercent(600, 601, { startMinute: 480, endMinute: 720 })
  assert.ok(span)
  assert.equal(Math.round(span.width * 10) / 10, 0.4)
})

test('při souběhu je osádka blíž činnostem než OUT', () => {
  const lanes = modeLanes(true, true)
  assert.deepEqual(lanes, ['out', 'crew'])
  assert.ok(lanes.indexOf('crew') > lanes.indexOf('out'))
  assert.deepEqual(modeLanes(true, false), ['crew'])
  assert.deepEqual(modeLanes(false, true), ['out'])
})

test('navazující osádka se spojí, ruční zadání ne', () => {
  const merged = mergeCrewIntervals([
    activity({ startMs: 0, endMs: 60_000, isCrew: true }),
    activity({ startMs: 60_000, endMs: 120_000, isCrew: true, isManualEntry: true }),
    activity({ startMs: 120_000, endMs: 180_000, isCrew: true }),
  ])
  assert.deepEqual(merged, [
    { startMs: 0, endMs: 60_000 },
    { startMs: 120_000, endMs: 180_000 },
  ])
})

test('značka začátku je vpravo od času a cílová vlevo, obě s kódem země', () => {
  const events: AxisEvent[] = [
    { minute: 100, ms: 100, code: 'CZ', kind: 'start' },
    { minute: 400, ms: 400, code: 'DE', kind: 'end' },
  ]
  const placed = layoutMarks(
    events.map((event) => ({ minute: event.minute, events: [event] })),
    (minute) => minute,
    800,
    (group) => ({ text: group[0]?.kind === 'start' ? `${group[0].code} ▶` : `◀ ${group[0]?.code}`, width: 48 }),
  )
  const start = placed.find((mark) => mark.text.startsWith('CZ'))
  const end = placed.find((mark) => mark.text.includes('DE'))
  assert.equal(start?.text, 'CZ ▶')
  assert.equal(end?.text, '◀ DE')
  assert.ok(start && start.left >= 100)
  assert.ok(end && end.left + end.width <= 400)
})

test('krátké úseky blízko sebe tvoří jednu skupinu', () => {
  const clusters = clusterShortSegments([
    { startPx: 10, endPx: 12 },
    { startPx: 20, endPx: 22 },
    { startPx: 200, endPx: 204 },
  ])
  assert.equal(clusters.length, 2)
  assert.equal(clusters[0]?.length, 2)
})
