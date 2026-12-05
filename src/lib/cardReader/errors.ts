export type CardReaderErrorCode =
  | 'unsupported'
  | 'pcsc_unavailable'
  | 'denied'
  | 'open'
  | 'blocked'
  | 'busy'
  | 'timeout'
  | 'no_card'
  | 'no_reader'
  | 'protocol'
  | 'empty'

export const PCSC_UNAVAILABLE_MESSAGE =
  'Na tomto počítači se karta čte přes systémovou službu čtečky (PC/SC). Služba na adrese 127.0.0.1:8787 nyní neběží, proto se čtení nespustilo. Spusťte aplikaci včetně místní služby a akci zopakujte. Ostatní programy, které čtečku používají, před čtením ukončete.'

export const USB_BLOCKED_MESSAGE =
  'Prohlížeč čtečku rozpoznal, ale z bezpečnostních důvodů k ní webové stránce přístup nepovolil. Ve Windows lze použít tlačítko Stažení dat s místní službou PC/SC.'

export const NO_CARD_MESSAGE =
  'Ve čtečce není karta. Vložte kartu řidiče čipem napřed a čtení spusťte až potom.'

export function cardReaderStepLabel(step: string): string {
  switch (step) {
    case 'select-gen2':
      return 'výběr aplikace 2. generace'
    case 'close':
      return 'uzavření spojení se čtečkou'
    case 'open':
      return 'otevření čtečky'
    case 'select-gen1':
      return 'výběr aplikace tachografu'
    case 'select-mf':
      return 'výběr hlavního souboru'
    case 'select-ef':
      return 'výběr souboru na kartě'
    case 'read':
      return 'čtení souboru na kartě'
    case 'decode':
      return 'dekódování výpisu'
    default:
      return 'požadavek na kartu'
  }
}

const SAFE_DECODE_PREFIXES = ['Soubor', 'Parser v prohlížeči', 'Obsah souboru', 'Výpis']

/** Text chyby dekódování. Zpráva parseru se nepřebírá, může obsahovat data karty. */
export function decodeFailureMessage(cause: unknown): string {
  const prefix = `Dekódování výpisu selhalo (krok: ${cardReaderStepLabel('decode')}).`
  if (cause instanceof Error) {
    const text = cause.message.trim()
    if (text.length > 0 && text.length <= 300 && SAFE_DECODE_PREFIXES.some((item) => text.startsWith(item))) {
      return `${prefix} ${text}`
    }
  }
  return `${prefix} Výpis se nepodařilo zpracovat.`
}

export class CardReaderError extends Error {
  readonly code: CardReaderErrorCode
  readonly diagnostic?: string

  constructor(code: CardReaderErrorCode, message: string, diagnostic?: string) {
    super(message)
    this.name = 'CardReaderError'
    this.code = code
    this.diagnostic = diagnostic
  }
}
