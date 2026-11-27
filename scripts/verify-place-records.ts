import assert from 'node:assert/strict'
import test from 'node:test'
import { cardToGraph } from '../src/utils/cardToGraph.ts'
import { mapDddParserJson } from '../src/utils/dddMapper.ts'

const AT = '2026-04-10T07:00:00Z'

function card(places: {
  file1?: Record<string, unknown>[]
  file2?: Record<string, unknown>[]
}) {
  return mapDddParserJson({
    card_identification_and_driver_card_holder_identification_1: {
      card_identification: { card_number: 'TEST' },
    },
    card_place_daily_work_period_1: { place_records: places.file1 ?? [] },
    card_place_daily_work_period_2: { place_records: places.file2 ?? [] },
  })
}

test('stejný čas a různý typ zůstanou dva záznamy a shodná kopie jednou', () => {
  const mapped = card({
    file2: [
      { entry_time: AT, entry_type_daily_work_period: 0, daily_work_period_country: 12 },
    ],
    file1: [
      { entry_time: AT, entry_type_daily_work_period: 0, daily_work_period_country: 12 },
      { entry_time: AT, entry_type_daily_work_period: 1, daily_work_period_country: 12 },
    ],
  })
  const places = mapped.locations.filter((location) => location.recordType === 'start_country' || location.recordType === 'end_country')
  assert.equal(places.length, 2)
  assert.deepEqual(
    places.map((location) => [location.entryType, location.recordType, location.placeFile, location.countryCode]),
    [
      [0, 'start_country', 'card_place_2', 'CZ'],
      [1, 'end_country', 'card_place_1', 'CZ'],
    ],
  )
})

test('typy 0 až 5 se zachovají a soubor karty není generace tachografu', () => {
  const mapped = card({
    file1: [0, 1, 2, 3, 4, 5].map((entryType) => ({
      entry_time: AT,
      entry_type_daily_work_period: entryType,
      daily_work_period_country: 12,
    })),
  })
  const places = mapped.locations.filter((location) => location.placeFile === 'card_place_1')
  assert.deepEqual(places.map((location) => location.entryType), [0, 1, 2, 3, 4, 5])
  assert.deepEqual(places.map((location) => location.recordType), [
    'start_country',
    'end_country',
    'start_country',
    'end_country',
    'start_country',
    'end_country',
  ])
  assert.deepEqual(places.map((location) => location.isManualEntry), [false, false, true, true, false, false])
  assert.equal(places.every((location) => location.placeFile === 'card_place_1'), true)
})

const GPS = { latitude: 50.08781, longitude: 14.42046 }
const OTHER_GPS = { latitude: 48.2082, longitude: 16.3738 }

function countryPlaces(file1?: Record<string, unknown>[], file2?: Record<string, unknown>[]) {
  return card({ file1, file2 }).locations.filter(
    (location) => location.recordType === 'start_country' || location.recordType === 'end_country',
  )
}

function entry(extra: Record<string, unknown> = {}) {
  return {
    entry_time: AT,
    entry_type_daily_work_period: 0,
    daily_work_period_country: 12,
    ...extra,
  }
}

function withGps(geo: { latitude: number; longitude: number } | null, extra: Record<string, unknown> = {}) {
  if (!geo) return entry(extra)
  return entry({ ...extra, entry_gnss_place_record: { geo_coordinates: geo } })
}

test('kopie bez GPS a kopie s GPS je jedna značka s polohou, v obou pořadích', () => {
  for (const [withoutGps, withPosition] of [
    ['file2', 'file1'],
    ['file1', 'file2'],
  ] as const) {
    const places = countryPlaces(
      withoutGps === 'file1' ? [withGps(null)] : [withGps(GPS)],
      withoutGps === 'file2' ? [withGps(null)] : [withGps(GPS)],
    )
    assert.equal(places.length, 1)
    assert.equal(places[0]?.latitude, GPS.latitude)
    assert.equal(places[0]?.longitude, GPS.longitude)
    assert.equal(places[0]?.placeFile, withPosition === 'file2' || withoutGps === 'file2' ? 'card_place_2' : 'card_place_1')
  }
})

test('nulové souřadnice se doplní platnou polohou z druhé kopie', () => {
  const places = countryPlaces(
    [withGps(GPS)],
    [withGps({ latitude: 0, longitude: 0 })],
  )
  assert.equal(places.length, 1)
  assert.equal(places[0]?.latitude, GPS.latitude)
  assert.equal(places[0]?.longitude, GPS.longitude)
})

test('dvě různé platné polohy, jiný region nebo jiný odometr zůstanou dva záznamy', () => {
  const positions = countryPlaces([withGps(OTHER_GPS)], [withGps(GPS)])
  assert.deepEqual(
    positions.map((location) => [location.latitude, location.longitude]),
    [
      [GPS.latitude, GPS.longitude],
      [OTHER_GPS.latitude, OTHER_GPS.longitude],
    ],
  )

  const regions = countryPlaces(
    [withGps(null, { daily_work_period_region: 2, vehicle_odometer_value: 1000 })],
    [withGps(GPS, { daily_work_period_region: 1, vehicle_odometer_value: 1000 })],
  )
  assert.equal(regions.length, 2)

  const odometers = countryPlaces(
    [withGps(null, { daily_work_period_region: 1, vehicle_odometer_value: 2000 })],
    [withGps(GPS, { daily_work_period_region: 1, vehicle_odometer_value: 1000 })],
  )
  assert.equal(odometers.length, 2)
})

test('region nebo odometr jen v jedné kopii zadání nesplitne a GPS zůstane', () => {
  const places = countryPlaces(
    [withGps(GPS, { daily_work_period_region: 4, vehicle_odometer_value: 1500 })],
    [withGps(null)],
  )
  assert.equal(places.length, 1)
  assert.equal(places[0]?.latitude, GPS.latitude)
  assert.equal(places[0]?.placeFile, 'card_place_2')
})

test('samostatný GNSS záznam zůstane v grafu vedle jedné značky země', () => {
  const mapped = mapDddParserJson({
    card_identification_and_driver_card_holder_identification_1: {
      card_identification: { card_number: 'TEST' },
    },
    card_place_daily_work_period_2: { place_records: [withGps(null)] },
    card_place_daily_work_period_1: { place_records: [withGps(GPS)] },
    gnss_accumulated_driving: {
      gnss_accumulated_driving_records: [
        {
          time_stamp: AT,
          gnss_place_record: { geo_coordinates: OTHER_GPS },
        },
      ],
    },
  })
  const places = mapped.locations.filter(
    (location) => location.recordType === 'start_country' || location.recordType === 'end_country',
  )
  const gnss = mapped.locations.filter((location) => location.recordType === 'gps')
  assert.equal(places.length, 1)
  assert.equal(places[0]?.latitude, GPS.latitude)
  assert.equal(gnss.length, 1)
  assert.equal(gnss[0]?.latitude, OTHER_GPS.latitude)

  const graph = cardToGraph(mapped)
  const countryOnGraph = graph.recordedGpsLocations.filter((record) => record.recordType === 'start_country')
  assert.equal(graph.countryMarkers.length, 1)
  assert.equal(countryOnGraph.length, 1)
  assert.equal(countryOnGraph[0]?.latitude, GPS.latitude)
  assert.equal(countryOnGraph[0]?.longitude, GPS.longitude)
  assert.equal(graph.recordedGpsLocations.filter((record) => record.recordType === 'gps_3h').length, 1)
})

test('stejný čas a jiná země zůstanou oba záznamy', () => {
  const mapped = card({
    file2: [
      { entry_time: AT, entry_type_daily_work_period: 0, daily_work_period_country: 12 },
      { entry_time: AT, entry_type_daily_work_period: 0, daily_work_period_country: 13 },
    ],
  })
  assert.deepEqual(
    mapped.locations.map((location) => [location.entryType, location.countryCode]),
    [
      [0, 'CZ'],
      [0, 'DE'],
    ],
  )
})
