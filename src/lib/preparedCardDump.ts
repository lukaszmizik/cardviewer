import type { DriverCardData } from '../types/tacho'
import { decodeFailureMessage } from './cardReader/errors'
import { decodeDownloadedCard } from './cardReader/tachographDownload'
import { dddFileName, saveDownloadedDdd } from './saveDownloadedDdd'
import { mapDddParserJson } from '../utils/dddMapper'
import { parseDddBinary } from '../utils/dddParser'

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
    cardNumber: '',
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
          fileName: fileName ?? dddFileName(''),
        }
      },
      onStatus,
    )
  } catch (cause) {
    throw new Error(decodeFailureMessage(cause))
  }
}
