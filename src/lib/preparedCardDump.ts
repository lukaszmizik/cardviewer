import type { DriverCardData } from '../types/tacho'
import { decodeFailureMessage } from './cardReader/errors'
import { decodeDownloadedCard } from './cardReader/tachographDownload'
import { dddFileName, saveDownloadedDdd } from './saveDownloadedDdd'
import { mapDddParserJson } from '../utils/dddMapper'
import { looksLikeJson, parseDddBinary } from '../utils/dddParser'

export const USB_DUMP_READY = 'Výpis z karty je připravený.'

export type PreparedCardDump = {
  bytes: Uint8Array
  missingFiles: string[]
}

export type PreparedDumpDecode = {
  card: DriverCardData
  parserJson: unknown
  fileName: string
}

/** Druhé kliknutí, dokud první akce běží, se nespustí. */
export function createActionLock() {
  let held = false
  return async function run<T>(action: () => Promise<T>): Promise<T | undefined> {
    if (held) return undefined
    held = true
    try {
      return await action()
    } finally {
      held = false
    }
  }
}

/** Zapíše přesně načtené bajty. Zrušení dialogu vrátí null a výpis zůstane připravený. */
export function savePreparedDump(dump: PreparedCardDump): Promise<string | null> {
  return saveDownloadedDdd({
    bytes: dump.bytes,
    missingFiles: dump.missingFiles,
    cardNumber: cardNumberFromDump(dump.bytes),
  })
}

/** Stejné bajty předá parseru v prohlížeči. Při chybě výpis nemění. */
export async function decodePreparedDump(
  dump: PreparedCardDump,
  fileName: string | null,
  onStatus?: (message: string) => void,
): Promise<PreparedDumpDecode> {
  try {
    return await decodeDownloadedCard(
      dump.bytes,
      async (bytes) => {
        const parserJson = await parseDddBinary(bytes)
        return {
          card: mapDddParserJson(parserJson),
          parserJson,
          fileName: fileName ?? dddFileName(cardNumberFromDump(bytes)),
        }
      },
      onStatus,
    )
  } catch (cause) {
    throw new Error(decodeFailureMessage(cause))
  }
}

/**
 * Číslo z identifikace DDD jako text. Úvodní nuly jsou součást čísla, ne číselná hodnota.
 * Nepřečtené číslo vrátí prázdný řetězec a název skončí jako „bezcisla“.
 */
export function cardNumberFromDump(bytes: Uint8Array): string {
  try {
    if (looksLikeJson(bytes)) return cardNumberFromParserJson(JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(bytes)))
    return cardNumberFromTlv(bytes)
  } catch {
    return ''
  }
}

function cardNumberFromParserJson(value: unknown): string {
  const card = value && typeof value === 'object' ? (value as Record<string, unknown>) : null
  if (!card) return ''
  const blocks = [
    card.card_identification_and_driver_card_holder_identification_2,
    card.card_identification_and_driver_card_holder_identification_1,
  ]
  for (const block of blocks) {
    const identification = block && typeof block === 'object' ? (block as Record<string, unknown>).card_identification : null
    const number = identification && typeof identification === 'object' ? (identification as Record<string, unknown>).card_number : null
    if (typeof number === 'string' && number.trim() !== '') return number.trim()
  }
  return ''
}

function cardNumberFromTlv(bytes: Uint8Array): string {
  const data = bytes.length > 2 && bytes[0] === 0x76 && bytes[1] === 0x06 ? bytes.subarray(2) : bytes
  let gen1 = ''
  let gen2 = ''
  let offset = 0
  while (offset + 5 <= data.length) {
    const tag0 = data[offset]!
    const tag1 = data[offset + 1]!
    const tag2 = data[offset + 2]!
    const size = (data[offset + 3]! << 8) | data[offset + 4]!
    offset += 5
    if (size === 0 || offset + size > data.length) break
    const payload = data.subarray(offset, offset + size)
    offset += size
    const gen2Tag = tag0 === 0x05 && tag1 === 0x20 && tag2 === 0x02
    const gen1Tag = tag0 === 0x05 && tag1 === 0x20 && tag2 === 0x00
    if (!gen2Tag && !gen1Tag) continue
    const number = cardNumberFromIdentification(payload)
    if (!number) continue
    if (gen2Tag) gen2 = number
    else gen1 = number
  }
  return gen2 || gen1
}

function cardNumberFromIdentification(payload: Uint8Array): string {
  if (payload.length < 17) return ''
  let start = 1
  let end = 17
  const pad = (byte: number) => byte === 0x00 || byte === 0xff || byte === 0x20
  while (start < end && pad(payload[start]!)) start += 1
  while (end > start && pad(payload[end - 1]!)) end -= 1
  let text = ''
  for (let index = start; index < end; index += 1) {
    const byte = payload[index]!
    if (byte < 0x20 || byte > 0x7e) return ''
    text += String.fromCharCode(byte)
  }
  return text
}
