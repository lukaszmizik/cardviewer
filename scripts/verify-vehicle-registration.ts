import assert from 'node:assert/strict'
import test from 'node:test'
import { mapDddParserJson } from '../src/utils/dddMapper.ts'
import { cardToGraph } from '../src/utils/cardToGraph.ts'
import type { Activity, ActivityKind } from '../src/types/tacho.ts'

const DAY = Date.parse('2022-10-21T00:00:00.000Z')
const NEXT = Date.parse('2022-10-22T00:00:00.000Z')

function at(hour: number, minute: number, second = 0): number {
  return Date.parse(
    `2022-10-21T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}.000Z`,
  )
}

function change(minutes: number, cardPresent: boolean, slot: 1 | 2, workType: number) {
  return {
    driver: slot === 1,
    card_present: cardPresent,
    work_type: workType,
    minutes,
  }
}

function octoberCard() {
  return mapDddParserJson({
    card_identification_and_driver_card_holder_identification_1: {
      card_identification: { card_number: 'PLATE' },
    },
    card_driver_activity_1: {
      decoded_activity_daily_records: [
        {
          activity_record_date: new Date(DAY).toISOString(),
          activity_change_info: [
            change(11 * 60 + 51, true, 1, 0),
            change(11 * 60 + 54, false, 1, 0),
            change(11 * 60 + 57, true, 1, 0),
            change(12 * 60, false, 1, 0),
          ],
        },
        {
          activity_record_date: new Date(NEXT).toISOString(),
          activity_change_info: [change(0, true, 2, 3)],
        },
      ],
    },
    card_vehicles_used_1: {
      card_vehicle_records: [
        {
          vehicle_first_use: '2022-10-21T11:51:02Z',
          vehicle_last_use: '2022-10-21T12:00:17Z',
          vehicle_registration: { vehicle_registration_number: '1TI0490' },
        },
      ],
    },
  })
}

function expectRow(
  activity: Activity,
  start: number,
  end: number,
  kind: ActivityKind,
  slot: 1 | 2 | undefined,
  plate: string | undefined,
) {
  assert.equal(activity.startUtc, start)
  assert.equal(activity.endUtc, end)
  assert.equal(activity.durationMinutes, Math.round((end - start) / 60_000))
  assert.equal(activity.kind, kind)
  assert.equal(activity.slot, slot)
  assert.equal(activity.registration, plate)
}

test('21. 10. 2022: RZ jen u vložené karty a jen když použití vozidla činnost pokryje', () => {
  const card = octoberCard()
  const shown = card.activities.filter((activity) => activity.durationMinutes > 0)
  const day = shown.filter((activity) => activity.startUtc < NEXT)
  const nextDay = shown.filter((activity) => activity.startUtc >= NEXT)

  assert.equal(day.length, 4)
  expectRow(day[0]!, at(11, 51), at(11, 54), 'rest', 1, '1TI0490')
  expectRow(day[1]!, at(11, 54), at(11, 57), 'unknown', 1, undefined)
  expectRow(day[2]!, at(11, 57), at(12, 0), 'rest', 1, '1TI0490')
  expectRow(day[3]!, at(12, 0), NEXT, 'unknown', 1, undefined)
  assert.equal(day[0]!.startUtc < at(11, 51, 2), true)
  assert.equal(at(11, 51, 2) - day[0]!.startUtc, 2_000)

  expectRow(nextDay[0]!, NEXT, NEXT + 24 * 60 * 60_000, 'driving', 2, undefined)

  const graph = cardToGraph(card, 'utc')
  const graphDay = graph.days.find((item) => item.dateStr === '21.10.2022')
  assert.ok(graphDay)
  const listed = [...graphDay.activities].sort((left, right) => left.startMs - right.startMs || (left.slot ?? 0) - (right.slot ?? 0))
  assert.deepEqual(
    listed.map((activity) => [activity.startMs, activity.endMs, activity.type, activity.slot, activity.registration ?? null, activity.durationMinutes]),
    [
      [at(11, 51), at(11, 54), 'odpočinek', 1, '1TI0490', 3],
      [at(11, 54), at(11, 57), 'neznámá', 1, null, 3],
      [at(11, 57), at(12, 0), 'odpočinek', 1, '1TI0490', 3],
      [at(12, 0), NEXT, 'neznámá', 1, null, 12 * 60],
    ],
  )
  const detail = graphDay.activities.find((activity) => activity.startMs === at(11, 51))
  const row = listed.find((activity) => activity.startMs === at(11, 51))
  assert.equal(detail?.registration, row?.registration)
  assert.equal(detail?.registration, '1TI0490')
})
