import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { mapDddParserJson } from '../src/utils/dddMapper.ts'
import { cardToGraph } from '../src/utils/cardToGraph.ts'
import type { Activity, DriverCardData } from '../src/types/tacho.ts'

const DAY = 24 * 60 * 60_000
const JUNE6 = Date.parse('2023-06-06T00:00:00.000Z')

function activityRecord(dateMs: number, changes: number[][]) {
  return {
    activity_record_date: new Date(dateMs).toISOString(),
    activity_change_info: changes,
  }
}

function manualRestCard() {
  return mapDddParserJson({
    card_identification_and_driver_card_holder_identification_1: {
      card_identification: { card_number: 'REST' },
    },
    card_driver_activity_1: {
      decoded_activity_daily_records: [activityRecord(JUNE6, [[0x63, 0x24]])],
    },
    card_driver_activity_2: {
      decoded_activity_daily_records: [
        activityRecord(JUNE6, [[0x23, 0x24]]),
        activityRecord(JUNE6 + DAY, [[0x60, 0x00]]),
        activityRecord(JUNE6 + 2 * DAY, [[0x60, 0x00]]),
        activityRecord(JUNE6 + 3 * DAY, [[0x60, 0x00], [0x1b, 0x32]]),
      ],
    },
  })
}

function graphCard(activities: Activity[]): DriverCardData {
  return {
    cardNumber: 'T',
    firstName: '',
    surname: '',
    lastWithdrawalUtc: null,
    activities,
    locations: [],
    violations: [],
  }
}

function runPragueGraph() {
  const graph = cardToGraph(manualRestCard(), 'local')
  const rests = graph.days.flatMap((day) => day.activities.filter((activity) => activity.type === 'odpočinek' && activity.isManualEntry === true))
  assert.equal(rests.length > 0, true)
  const first = rests[0]!
  const last = rests[rests.length - 1]!
  const started = new Date(first.startMs)
  const ended = new Date(last.endMs)
  assert.equal(started.getFullYear(), 2023)
  assert.equal(started.getMonth(), 5)
  assert.equal(started.getDate(), 6)
  assert.equal(started.getHours(), 15)
  assert.equal(started.getMinutes(), 24)
  assert.equal(ended.getFullYear(), 2023)
  assert.equal(ended.getMonth(), 5)
  assert.equal(ended.getDate(), 9)
  assert.equal(ended.getHours(), 15)
  assert.equal(ended.getMinutes(), 38)
  assert.equal(rests.every((activity) => activity.originalDurationMinutes === 72 * 60 + 14), true)
  assert.equal(rests.every((activity, index) => index === 0 || rests[index - 1]!.endMs === activity.startMs), true)

  const driveStart = new Date(2023, 5, 11, 9, 0).getTime()
  const workStart = new Date(2023, 5, 11, 9, 26).getTime()
  const workEnd = new Date(2023, 5, 11, 9, 27).getTime()
  const midnight = new Date(2023, 5, 12, 0, 0).getTime()
  const slotGraph = cardToGraph(graphCard([
    { id: 'drive', kind: 'driving', startUtc: driveStart, endUtc: workStart, durationMinutes: 26, slot: 1 },
    { id: 'work', kind: 'work', startUtc: workStart, endUtc: workEnd, durationMinutes: 1, slot: 2 },
    { id: 'unknown', kind: 'unknown', startUtc: driveStart, endUtc: midnight, durationMinutes: 15 * 60, slot: 2 },
  ]), 'local')
  const day = slotGraph.days.find((item) => item.dateStr === '11.06.2023')
  assert.ok(day)
  assert.deepEqual(
    day.activities.map((activity) => [activity.slot, activity.type, activity.startMs, activity.endMs]),
    [
      [1, 'řízení', driveStart, workStart],
      [2, 'práce', workStart, workEnd],
      [2, 'neznámá', workEnd, midnight],
    ],
  )
}

if (process.argv.includes('--check')) {
  runPragueGraph()
  process.exit(0)
}

test('graf v Europe/Prague ukáže ruční odpočinek a šedou mezeru ve slotu 2', () => {
  const cli = fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url))
  const result = spawnSync(
    process.execPath,
    [cli, fileURLToPath(import.meta.url), '--check'],
    { env: { ...process.env, TZ: 'Europe/Prague' }, encoding: 'utf8' },
  )
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`)
})
