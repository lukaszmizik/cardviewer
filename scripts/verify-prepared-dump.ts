import assert from 'node:assert/strict'
import test from 'node:test'
import { cardNumberFromDump, createActionLock, decodePreparedDump, savePreparedDump } from '../src/lib/preparedCardDump.ts'

const AT = '2026-04-10T07:00:00Z'

function jsonDump() {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      card_identification_and_driver_card_holder_identification_1: {
        card_identification: { card_number: 'TEST' },
      },
      card_place_daily_work_period_2: {
        place_records: [
          {
            entry_time: AT,
            entry_type_daily_work_period: 0,
            daily_work_period_country: 12,
          },
        ],
      },
      card_place_daily_work_period_1: {
        place_records: [
          {
            entry_time: AT,
            entry_type_daily_work_period: 0,
            daily_work_period_country: 12,
            entry_gnss_place_record: { geo_coordinates: { latitude: 50.08781, longitude: 14.42046 } },
          },
        ],
      },
    }),
  )
  return { bytes, missingFiles: [] as string[] }
}

function installPicker(pick: (options?: { suggestedName?: string }) => Promise<unknown>) {
  Object.assign(globalThis, {
    window: {
      showSaveFilePicker: pick,
    },
  })
}

test('zrušení uložení nechá stejné bajty připravené k dekódování', async () => {
  const dump = jsonDump()
  installPicker(async () => {
    throw new DOMException('The user aborted a request.', 'AbortError')
  })
  const saved = await savePreparedDump(dump)
  assert.equal(saved, null)

  const decoded = await decodePreparedDump(dump, null)
  assert.equal(decoded.card.cardNumber, 'TEST')
  assert.equal(decoded.card.locations.length, 1)
  assert.equal(decoded.card.locations[0]?.latitude, 50.08781)
  assert.match(decoded.fileName, /^karta_TEST_\d{8}_\d+\.DDD$/)
})

test('uložení zapíše přesně načtené bajty a následné dekódování použije stejný výpis', async () => {
  const dump = jsonDump()
  let written = new Uint8Array()
  installPicker(async () => ({
    async createWritable() {
      return {
        async write(data: Uint8Array) {
          written = new Uint8Array(data)
        },
        async close() {},
        async abort() {},
      }
    },
    async getFile() {
      return { name: 'karta_bezcisla_test.DDD', size: dump.bytes.byteLength }
    },
  }))

  const saved = await savePreparedDump(dump)
  assert.equal(saved, 'karta_bezcisla_test.DDD')
  assert.equal(written.byteLength, dump.bytes.byteLength)
  assert.deepEqual([...written], [...dump.bytes])

  const decoded = await decodePreparedDump(dump, saved)
  assert.equal(decoded.fileName, saved)
  assert.equal(decoded.card.locations[0]?.latitude, 50.08781)
})

function identificationTlv(cardNumber: string): Uint8Array {
  const payload = new Uint8Array(137)
  payload[0] = 12
  const encoded = new TextEncoder().encode(cardNumber)
  payload.set(encoded.subarray(0, 16), 1)
  const file = new Uint8Array(5 + payload.length)
  file.set([0x05, 0x20, 0x02, 0x00, payload.length], 0)
  file.set(payload, 5)
  return file
}

test('název zachová úvodní nuly čísla karty a původní bajty', async () => {
  const number = '0001710713700000'
  const dump = { bytes: identificationTlv(number), missingFiles: [] as string[] }
  assert.equal(cardNumberFromDump(dump.bytes), number)
  let suggestedName = ''
  let written = new Uint8Array()
  installPicker(async (options?: { suggestedName?: string }) => {
    suggestedName = options?.suggestedName ?? ''
    return {
      async createWritable() {
        return {
          async write(data: Uint8Array) {
            written = new Uint8Array(data)
          },
          async close() {},
          async abort() {},
        }
      },
      async getFile() {
        return { name: suggestedName, size: dump.bytes.byteLength }
      },
    }
  })
  const saved = await savePreparedDump(dump)
  assert.match(suggestedName, /^karta_0001710713700000_\d{8}_\d+\.DDD$/)
  assert.equal(saved, suggestedName)
  assert.deepEqual([...written], [...dump.bytes])
})

test('JSON číslo karty zůstane řetězec včetně úvodních nul', () => {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      card_identification_and_driver_card_holder_identification_1: {
        card_identification: { card_number: '0001710713700000' },
      },
    }),
  )
  assert.equal(cardNumberFromDump(bytes), '0001710713700000')
})

test('výpis bez čitelného čísla se uloží jako bezcisla a bajty zůstanou', async () => {
  const dump = { bytes: new Uint8Array([1, 2, 3, 4]), missingFiles: [] as string[] }
  assert.equal(cardNumberFromDump(dump.bytes), '')
  let suggestedName = ''
  let written = new Uint8Array()
  installPicker(async (options?: { suggestedName?: string }) => {
    suggestedName = options?.suggestedName ?? ''
    return {
      async createWritable() {
        return {
          async write(data: Uint8Array) {
            written = new Uint8Array(data)
          },
          async close() {},
          async abort() {},
        }
      },
      async getFile() {
        return { name: suggestedName, size: dump.bytes.byteLength }
      },
    }
  })
  const saved = await savePreparedDump(dump)
  assert.match(suggestedName, /^karta_bezcisla_\d{8}_\d+\.DDD$/)
  assert.equal(saved, suggestedName)
  assert.deepEqual([...written], [...dump.bytes])
})

test('přímé dekódování nepotřebuje předchozí uložení', async () => {
  const dump = jsonDump()
  const decoded = await decodePreparedDump(dump, null)
  assert.equal(decoded.card.locations.length, 1)
  assert.equal(decoded.card.locations[0]?.latitude, 50.08781)
})

test('neplatný výpis při dekódování zůstane beze změny', async () => {
  const bytes = new TextEncoder().encode('{')
  const dump = { bytes, missingFiles: [] }
  await assert.rejects(() => decodePreparedDump(dump, null), /Dekódování výpisu selhalo/)
  assert.deepEqual([...dump.bytes], [...bytes])
})

test('druhé kliknutí během první akce se nespustí', async () => {
  const run = createActionLock()
  let calls = 0
  const first = run(async () => {
    calls += 1
    await new Promise((resolve) => setTimeout(resolve, 20))
    return 'prvni'
  })
  const second = run(async () => {
    calls += 1
    return 'druhy'
  })
  assert.equal(await first, 'prvni')
  assert.equal(await second, undefined)
  assert.equal(calls, 1)
})
