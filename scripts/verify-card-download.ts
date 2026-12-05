import assert from 'node:assert/strict'
import test from 'node:test'
import { CardReaderError, decodeFailureMessage } from '../src/lib/cardReader/errors.ts'
import { ReaderConnection, type CardChannel } from '../src/lib/cardReader/pcscBridge.ts'
import { decodeDownloadedCard, downloadDriverCard, readDriverCard } from '../src/lib/cardReader/tachographDownload.ts'

type Gen2Mode = 'present' | 'absent' | 'other' | 'timeout' | 'transport'
type CloseMode = 'ok' | 'timeout' | 'busy' | 'hang'

class FakeCard implements CardChannel {
  readonly steps: string[] = []
  closes = 0
  private reads = 0
  private readonly gen2: Gen2Mode
  private readonly closeMode: CloseMode

  constructor(gen2: Gen2Mode, closeMode: CloseMode = 'ok') {
    this.gen2 = gen2
    this.closeMode = closeMode
  }

  async transmit(apdu: Uint8Array, step?: string): Promise<{ data: Uint8Array; sw1: number; sw2: number }> {
    this.steps.push(step ?? '')
    const aid = applicationId(apdu)
    if (aid === 'ff544143484f') return status(0x90, 0x00)
    if (aid === 'ff534d524454') return this.generation2()
    const fid = elementaryFile(apdu)
    if (fid === 0x0002) return status(0x90, 0x00)
    if (fid != null) return status(0x6a, 0x82)
    if (apdu[1] === 0xb0 || apdu[1] === 0xb1) {
      this.reads += 1
      return status(0x90, 0x00, new Uint8Array(this.reads === 1 ? 256 : 16))
    }
    if (apdu[1] === 0xa4) return status(0x90, 0x00)
    throw new Error('neočekávaný požadavek na kartu')
  }

  async close(): Promise<void> {
    this.closes += 1
    if (this.closeMode === 'timeout') {
      throw new CardReaderError(
        'timeout',
        'Časový limit vypršel při kroku uzavření spojení se čtečkou. Stažení není dokončené.',
      )
    }
    if (this.closeMode === 'busy') {
      throw new CardReaderError(
        'busy',
        'Předchozí požadavek na čtečku ještě běží (krok: výběr aplikace 2. generace). Nové čtení se nespustí.',
      )
    }
    if (this.closeMode === 'hang') return new Promise(() => {})
  }

  private generation2(): { data: Uint8Array; sw1: number; sw2: number } {
    if (this.gen2 === 'timeout') {
      throw new CardReaderError(
        'timeout',
        'Časový limit vypršel při kroku výběr aplikace 2. generace. Služba čtečky neodpověděla a stažení není dokončené.',
      )
    }
    if (this.gen2 === 'transport') {
      throw new CardReaderError(
        'protocol',
        'Přenos s kartou selhal (PC/SC 0x8010002F) (krok: výběr aplikace 2. generace, HTTP 502).',
      )
    }
    if (this.gen2 === 'absent') return status(0x6a, 0x82)
    if (this.gen2 === 'other') return status(0x6f, 0x00)
    return status(0x90, 0x00)
  }
}

function status(sw1: number, sw2: number, data = new Uint8Array()): { data: Uint8Array; sw1: number; sw2: number } {
  return { data, sw1, sw2 }
}

function applicationId(apdu: Uint8Array): string | null {
  if (apdu[1] !== 0xa4 || apdu[2] !== 0x04) return null
  return [...apdu.subarray(5)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

function elementaryFile(apdu: Uint8Array): number | null {
  if (apdu.length !== 7 || apdu[1] !== 0xa4 || apdu[2] !== 0x02) return null
  return ((apdu[5] ?? 0) << 8) | (apdu[6] ?? 0)
}

function messagesOf(card: FakeCard): Promise<{ messages: string[]; bytes: Uint8Array }> {
  const messages: string[] = []
  return readDriverCard(card, (info) => {
    messages.push(info.message)
  }).then((bytes) => ({ messages, bytes }))
}

test('Windows s dostupnou službou otevře PC/SC a nevybírá USB', async (t) => {
  const requestDevice = t.mock.fn()
  t.mock.getter(globalThis, 'navigator', () => ({ platform: 'Win32', usb: { requestDevice } }))
  const fetchBridge = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.endsWith('/health')) return new Response()
    assert.ok(url.endsWith('/pcsc/open'))
    return Response.json({ error: 'no_card' }, { status: 404 })
  })

  await assert.rejects(downloadDriverCard(), { code: 'no_card' })
  assert.equal(fetchBridge.mock.callCount(), 2)
  assert.equal(requestDevice.mock.callCount(), 0)
})

test('Windows s nedostupnou službou ohlásí důvod bez otevření výběru USB', async (t) => {
  const requestDevice = t.mock.fn()
  t.mock.getter(globalThis, 'navigator', () => ({ platform: 'Win32', usb: { requestDevice } }))
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] })
  t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('místní služba je nedostupná')
  })

  const result = assert.rejects(downloadDriverCard(), { code: 'pcsc_unavailable' })
  await new Promise<void>((resolve) => setImmediate(resolve))
  t.mock.timers.tick(12_000)
  await result
  assert.equal(requestDevice.mock.callCount(), 0)
})

test('přímé USB vyvolá výběr synchronně, bez dotazu na PC/SC', async (t) => {
  const requestDevice = t.mock.fn(async () => {
    throw new DOMException('výběr zrušen', 'NotFoundError')
  })
  t.mock.getter(globalThis, 'navigator', () => ({ platform: 'Win32', usb: { requestDevice } }))
  const fetchBridge = t.mock.method(globalThis, 'fetch')

  const pending = downloadDriverCard(undefined, undefined, 'webusb')
  assert.deepEqual(requestDevice.mock.calls[0]?.arguments, [{ filters: [{ classCode: 0x0b }] }])
  await assert.rejects(pending, { code: 'denied' })
  assert.equal(fetchBridge.mock.callCount(), 0)
})

test('karta s aplikací 2. generace se dočte a kroky zůstanou oddělené', async () => {
  const card = new FakeCard('present')
  const { messages, bytes } = await messagesOf(card)
  assert.ok(bytes.length >= 256)
  assert.equal(card.closes, 1)
  assert.ok(card.steps.includes('select-gen2'))
  assert.ok(messages.some((message) => message.includes('Vybírám aplikaci 2. generace')))
  assert.ok(messages.some((message) => message.includes('SW 9000')))
  assert.ok(messages.some((message) => message.includes('Čtu datové struktury 2. generace')))
  assert.equal(messages.at(-1)?.includes('Uzavírám spojení se čtečkou'), true)
  assert.equal(messages.some((message) => message.includes('Dekóduji')), false)
})

test('chybějící aplikace 2. generace dokončí data 1. generace a zapíše SW', async () => {
  const card = new FakeCard('absent')
  const { messages, bytes } = await messagesOf(card)
  assert.ok(bytes.length >= 256)
  assert.equal(card.closes, 1)
  const absent = messages.find((message) => message.includes('SW 6A82'))
  assert.ok(absent)
  assert.match(absent ?? '', /Dokončuji data 1\. generace/)
  assert.equal(messages.some((message) => message.includes('Čtu datové struktury 2. generace')), false)
  assert.equal(messages.at(-1)?.includes('Uzavírám spojení se čtečkou'), true)
})

test('jiné dokončené stavové slovo není úspěch 2. generace ani timeout', async () => {
  const card = new FakeCard('other')
  const { messages, bytes } = await messagesOf(card)
  assert.ok(bytes.length >= 256)
  assert.ok(messages.some((message) => message.includes('SW 6F00')))
  assert.equal(messages.some((message) => message.includes('Čtu datové struktury 2. generace')), false)
})

test('timeout při výběru aplikace není chybějící aplikace ani hotové stažení', async () => {
  const card = new FakeCard('timeout', 'busy')
  const messages: string[] = []
  await assert.rejects(
    () =>
      readDriverCard(card, (info) => {
        messages.push(info.message)
      }),
    (cause: unknown) => {
      assert.ok(cause instanceof CardReaderError)
      assert.equal(cause.code, 'timeout')
      assert.match(cause.message, /výběr aplikace 2\. generace/)
      assert.equal(cause.message.includes('Dokončuji data 1. generace'), false)
      assert.equal(cause.message.includes('6A82'), false)
      return true
    },
  )
  assert.equal(card.closes, 1)
  assert.equal(messages.some((message) => message.includes('Dokončuji data 1. generace')), false)
  assert.ok(messages.some((message) => message.includes('Uzavírám spojení se čtečkou')))
})

test('chyba přenosu při výběru aplikace čtení nedokončí', async () => {
  const card = new FakeCard('transport')
  await assert.rejects(
    () => readDriverCard(card, () => {}),
    (cause: unknown) => {
      assert.ok(cause instanceof CardReaderError)
      assert.equal(cause.code, 'protocol')
      assert.match(cause.message, /PC\/SC 0x8010002F/)
      assert.match(cause.message, /HTTP 502/)
      assert.equal(cause.message.includes('Dokončuji data 1. generace'), false)
      return true
    },
  )
  assert.equal(card.closes, 1)
})

test('timeout při zavírání spojení nezahodí už přečtený výpis', async () => {
  const card = new FakeCard('present', 'timeout')
  const messages: string[] = []
  const bytes = await readDriverCard(card, (info) => {
    messages.push(info.message)
  })
  assert.ok(bytes.length >= 256)
  assert.equal(card.closes, 1)
  assert.ok(messages.some((message) => message.includes('SW 9000')))
  assert.equal(messages.at(-1)?.includes('Uzavírám spojení se čtečkou'), true)
})

test('zaseknuté zavření pustí dekódování a nepustí novou relaci', async () => {
  const card = new FakeCard('absent', 'hang')
  const link = new ReaderConnection()
  let closeFinished = false
  const session: CardChannel = {
    transmit: (apdu, step) => card.transmit(apdu, step),
    close: () => {
      const pending = card.close().then(() => {
        closeFinished = true
      })
      link.release(() => pending)
      return pending
    },
  }
  let opens = 0
  const opened = await link.acquire(async () => {
    opens += 1
    return session
  })
  const bytes = await Promise.race([
    readDriverCard(opened, () => {}),
    new Promise<Uint8Array>((_, reject) => {
      setTimeout(() => reject(new Error('close drží hotový výpis')), 2500)
    }),
  ])
  assert.ok(bytes.length >= 256)
  assert.equal(closeFinished, false)
  assert.equal(card.closes, 1)

  let decoded = false
  const decodedLength = await decodeDownloadedCard(bytes, async (downloaded) => {
    decoded = true
    return downloaded.length
  })
  assert.equal(decoded, true)
  assert.equal(decodedLength, bytes.length)
  assert.equal(closeFinished, false)

  let secondOpen = 0
  await assert.rejects(
    () =>
      link.acquire(async () => {
        secondOpen += 1
        return session
      }),
    (cause: unknown) => {
      assert.ok(cause instanceof CardReaderError)
      assert.equal(cause.code, 'busy')
      return true
    },
  )
  assert.equal(secondOpen, 0)
  assert.equal(opens, 1)
  assert.equal(closeFinished, false)
})

test('chyba dekódování je samostatný krok a neobsahuje obsah karty', () => {
  const dumped = decodeFailureMessage(new Error(`EE ${'AB'.repeat(200)}`))
  assert.match(dumped, /dekódování výpisu/)
  assert.equal(dumped.includes('ABAB'), false)
  const known = decodeFailureMessage(new Error('Obsah souboru není platný výpis z karty řidiče.'))
  assert.match(known, /Obsah souboru není platný/)
})
