import { CardReaderError, cardReaderStepLabel, type CardReaderErrorCode } from './errors'

const PCSC_BASE = 'http://127.0.0.1:8787'

/** Delší než limit služby, aby se stihla vrátit její konkrétní chyba včetně kódu PC/SC. */
const PCSC_REQUEST_TIMEOUT_MS = 20_000

const KNOWN_CODES: readonly CardReaderErrorCode[] = [
  'unsupported',
  'denied',
  'open',
  'blocked',
  'busy',
  'timeout',
  'no_card',
  'no_reader',
  'protocol',
  'empty',
]

export type CardChannel = {
  transmit(apdu: Uint8Array, step?: string): Promise<{ data: Uint8Array; sw1: number; sw2: number }>
  close(): Promise<void>
}

type PcscErrorBody = { error?: string; message?: string; step?: string; pcsc?: string }

export async function pcscBridgeReady(): Promise<boolean> {
  try {
    const response = await fetch(`${PCSC_BASE}/health`, { signal: AbortSignal.timeout(700) })
    return response.ok
  } catch {
    return false
  }
}

async function waitForBridge(ms: number): Promise<boolean> {
  const started = Date.now()
  while (Date.now() - started < ms) {
    if (await pcscBridgeReady()) return true
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  return false
}

export async function ensurePcscBridge(): Promise<boolean> {
  if (await pcscBridgeReady()) return true
  return waitForBridge(12000)
}

function isRequestTimeout(cause: unknown): boolean {
  return cause instanceof Error && (cause.name === 'TimeoutError' || cause.name === 'AbortError')
}

function mapPcscCode(code: string | undefined, fallback: CardReaderErrorCode): CardReaderErrorCode {
  if (code != null && (KNOWN_CODES as readonly string[]).includes(code)) return code as CardReaderErrorCode
  return fallback
}

function sanitizeServerMessage(message: string | undefined): string {
  if (!message) return 'Požadavek na čtečku selhal.'
  const trimmed = message.trim()
  if (trimmed.length === 0 || trimmed.length > 300) return 'Požadavek na čtečku selhal.'
  return trimmed
}

function sanitizePcsc(value: string | undefined): string | null {
  if (!value || !/^0x[0-9A-Fa-f]{1,8}$/.test(value)) return null
  return value.toUpperCase()
}

function clientTimeoutMessage(step: string): string {
  return `Časový limit vypršel při kroku ${cardReaderStepLabel(step)}. Služba čtečky neodpověděla a stažení není dokončené. Pokud Windows požadavek ještě provádí, další čtení se nespustí.`
}

function failureMessage(step: string, status: number, body: PcscErrorBody | null): string {
  const detail = sanitizeServerMessage(body?.message)
  const extras: string[] = []
  if (!detail.includes('krok:')) extras.push(`krok: ${cardReaderStepLabel(step)}`)
  if (!detail.includes('HTTP')) extras.push(`HTTP ${status}`)
  const pcsc = sanitizePcsc(body?.pcsc)
  if (pcsc && !detail.toUpperCase().includes(pcsc)) extras.push(`PC/SC ${pcsc}`)
  return extras.length > 0 ? `${detail} (${extras.join(', ')})` : detail
}

function requestBody(bytes: Uint8Array): ArrayBuffer {
  const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
  return copy as ArrayBuffer
}

async function pcscFetch(path: string, step: string, body?: Uint8Array): Promise<Response> {
  const headers: Record<string, string> = { 'X-Pcsc-Step': step }
  if (body) headers['Content-Type'] = 'application/octet-stream'
  try {
    return await fetch(`${PCSC_BASE}${path}`, {
      method: 'POST',
      headers,
      body: body ? requestBody(body) : undefined,
      signal: AbortSignal.timeout(PCSC_REQUEST_TIMEOUT_MS),
    })
  } catch (cause) {
    if (isRequestTimeout(cause)) throw new CardReaderError('timeout', clientTimeoutMessage(step))
    throw new CardReaderError('open', `Místní služba čtečky neodpovídá (krok: ${cardReaderStepLabel(step)}).`)
  }
}

async function pcscFailure(response: Response, step: string, fallback: CardReaderErrorCode): Promise<CardReaderError> {
  const body = (await response.json().catch(() => null)) as PcscErrorBody | null
  return new CardReaderError(mapPcscCode(body?.error, fallback), failureMessage(step, response.status, body))
}

/** Jedna čtečka. Dokud close neskončí, acquire nespustí předanou funkci. */
export class ReaderConnection {
  private closing: Promise<void> | null = null

  acquire<T>(open: () => Promise<T>): Promise<T> {
    if (this.closing) {
      return Promise.reject(
        new CardReaderError(
          'busy',
          'Předchozí spojení se čtečkou ještě není uzavřené. Nová relace se neotevře.',
        ),
      )
    }
    return open()
  }

  release(close: () => Promise<void>): void {
    const job = Promise.resolve()
      .then(close)
      .then(
        () => undefined,
        () => undefined,
      )
    this.closing = job
    void job.finally(() => {
      if (this.closing === job) this.closing = null
    })
  }
}

const pcscConnection = new ReaderConnection()

/** Čtení přes ovladač Windows (PC/SC), stejnou cestou jako Datacho. */
export class PcscSession implements CardChannel {
  private released = false

  static open(): Promise<PcscSession> {
    return pcscConnection.acquire(async () => {
      const response = await pcscFetch('/pcsc/open', 'open')
      if (!response.ok) throw await pcscFailure(response, 'open', 'open')
      return new PcscSession()
    })
  }

  async transmit(apdu: Uint8Array, step = 'transmit'): Promise<{ data: Uint8Array; sw1: number; sw2: number }> {
    const response = await pcscFetch('/pcsc/transmit', step, apdu)
    if (!response.ok) throw await pcscFailure(response, step, 'protocol')
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length < 2) {
      throw new CardReaderError('protocol', `Karta vrátila neúplnou odpověď (krok: ${cardReaderStepLabel(step)}).`)
    }
    return {
      data: bytes.subarray(0, bytes.length - 2),
      sw1: bytes[bytes.length - 2]!,
      sw2: bytes[bytes.length - 1]!,
    }
  }

  close(): Promise<void> {
    if (this.released) return Promise.resolve()
    this.released = true
    pcscConnection.release(() => this.finishClose())
    return Promise.resolve()
  }

  private async finishClose(): Promise<void> {
    const response = await pcscFetch('/pcsc/close', 'close')
    if (!response.ok) throw await pcscFailure(response, 'close', 'open')
    console.info(`[card-reader] PC/SC spojení uvolněno (HTTP ${response.status})`)
  }
}
