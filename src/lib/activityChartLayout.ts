import { timeToX, type ClockMode } from './clock.ts'
import { FULL_DAY_MINUTES, type ZoomDomain } from './graphGeometry.ts'
import { getActivityDisplayColor } from './activityPresentation.ts'
import type { ActivityType, ParsedActivity } from '../workWeekTxtParser.ts'

export const SHIFT_LANE_HEIGHT = 22
export const MARK_LANE_HEIGHT = 23
export const WEEK_BAR_AREA = 38
export const DAY_BAR_AREA = 112
export const MODE_LANE_HEIGHT = 16
export const SHORT_LABEL_HEIGHT = 35
export const DAY_BAR_SCALE = 2.8
export const SHORT_SEGMENT_PX = 24
export const CLUSTER_GAP_PX = 64

const WEEKLY_REST_MIN = 45 * 60
const LONG_REST_MIN = 24 * 60

export type ModeKind = 'crew' | 'out'

export type AxisEventKind = 'start' | 'end' | 'ferry' | 'load' | 'unload' | 'both'

export type AxisEvent = {
  minute: number
  ms: number
  code: string
  kind: AxisEventKind
  /** Vlastní text značky, například znak tachografu nebo kotva trajektu. */
  label?: string
  glyph?: boolean
}

export type MarkGroup = {
  minute: number
  events: AxisEvent[]
}

export type PlacedMark = {
  events: AxisEvent[]
  lane: number
  left: number
  width: number
  text: string
}

export type CrewInterval = {
  startMs: number
  endMs: number
}

export function clockMinute(dayStartMs: number, ms: number, mode: ClockMode): number {
  return timeToX(dayStartMs, ms, mode) * FULL_DAY_MINUTES
}

export function spanPercent(
  startMinute: number,
  endMinute: number,
  zoom: ZoomDomain,
): { left: number; width: number } | null {
  const span = zoom.endMinute - zoom.startMinute
  if (!(span > 0)) return null
  if (endMinute <= zoom.startMinute || startMinute >= zoom.endMinute) return null
  const left = Math.max(0, (Math.min(startMinute, endMinute) - zoom.startMinute) / span)
  const right = Math.min(1, (Math.max(startMinute, endMinute) - zoom.startMinute) / span)
  if (right - left <= 0) return null
  return { left: left * 100, width: (right - left) * 100 }
}

export function activityBarHeight(type: ActivityType, daily: boolean): number {
  const base = type === 'pohotovost' ? 25 : type === 'práce' ? 28 : type === 'řízení' ? 32 : type === 'neznámá' ? 18 : 36
  return Math.round(base * (daily ? DAY_BAR_SCALE : 1))
}

export function activityGlyphColor(type: ActivityType): string {
  if (type === 'práce') return '#192833'
  if (type === 'neznámá') return '#3d5160'
  return '#ffffff'
}

export function activityBarColor(act: ParsedActivity): string {
  return getActivityDisplayColor(act)
}

export function restTitleKey(act: ParsedActivity): ActivityType {
  const minutes = act.originalDurationMinutes ?? act.durationMinutes
  if (act.type === 'odpočinek>45h' || ((act.type === 'odpočinek' || act.type === 'odpočinek>24h') && minutes >= WEEKLY_REST_MIN)) {
    return 'odpočinek>45h'
  }
  if (act.type === 'odpočinek>24h' || (act.type === 'odpočinek' && minutes >= LONG_REST_MIN)) return 'odpočinek>24h'
  return act.type
}

/** Osádka z příznaku team na činnostech. Ruční zadání zůstává jen na sloupci činnosti. */
export function mergeCrewIntervals(activities: readonly ParsedActivity[]): CrewInterval[] {
  const parts = activities
    .filter((activity) => activity.isCrew === true && activity.isManualEntry !== true && activity.endMs > activity.startMs)
    .sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs)
  const merged: CrewInterval[] = []
  for (const part of parts) {
    const last = merged[merged.length - 1]
    if (last && part.startMs <= last.endMs) last.endMs = Math.max(last.endMs, part.endMs)
    else merged.push({ startMs: part.startMs, endMs: part.endMs })
  }
  return merged
}

/**
 * Spodní pruh je OUT, horní (blíž činnostem) je osádka.
 * Jeden režim zabírá jen jeden pruh těsně pod grafem.
 */
export function modeLanes(hasCrew: boolean, hasOut: boolean): ModeKind[] {
  if (hasCrew && hasOut) return ['out', 'crew']
  if (hasOut) return ['out']
  if (hasCrew) return ['crew']
  return []
}

export function rowChrome(input: {
  shiftLanes: number
  markLanes: number
  daily: boolean
  modeLaneCount: number
  reserveShortLabels: boolean
}): { height: number; gutter: number; labels: number } {
  const marks = input.daily || input.markLanes > 1 ? MARK_LANE_HEIGHT * 2 : MARK_LANE_HEIGHT
  const bars = input.daily ? DAY_BAR_AREA : WEEK_BAR_AREA
  const labels = input.reserveShortLabels ? SHORT_LABEL_HEIGHT : 0
  const gutter = labels + input.modeLaneCount * MODE_LANE_HEIGHT
  const height = input.shiftLanes * SHIFT_LANE_HEIGHT + marks + bars + gutter
  return { height, gutter, labels }
}

export function scaleToWindow(scale: number): number {
  const clamped = Math.max(0, Math.min(100, scale))
  const windowMinutes = Math.round(FULL_DAY_MINUTES / Math.pow(360, clamped / 100))
  return Math.max(4, Math.min(FULL_DAY_MINUTES, windowMinutes))
}

export function windowToScale(windowMinutes: number): number {
  const clamped = Math.min(FULL_DAY_MINUTES, Math.max(4, windowMinutes))
  return Math.round((100 * Math.log(FULL_DAY_MINUTES / clamped)) / Math.log(360))
}

export function panAfterScale(panMinute: number, previousWindow: number, nextWindow: number): number {
  const center = panMinute + previousWindow / 2
  const maxPan = FULL_DAY_MINUTES - nextWindow
  return Math.max(0, Math.min(maxPan, Math.round(center - nextWindow / 2)))
}

/** Posun denního výřezu v minutách, včetně zlomků. Kraj dne ho zastaví. */
export function clampDayPan(panMinute: number, windowMinutes: number): number {
  const maxPan = Math.max(0, FULL_DAY_MINUTES - windowMinutes)
  if (!Number.isFinite(panMinute)) return 0
  return Math.max(0, Math.min(maxPan, panMinute))
}

/**
 * Tažení jako v původním denním grafu: pohyb ukazatele vpravo vrací čas,
 * jako by osa jela pod rukou. Stejný výsledek má dostat i posuvník.
 */
export function panFromPointer(panStart: number, deltaPx: number, trackPx: number, windowMinutes: number): number {
  if (!(trackPx > 0) || !(windowMinutes > 0)) return clampDayPan(panStart, windowMinutes)
  return clampDayPan(panStart - (deltaPx / trackPx) * windowMinutes, windowMinutes)
}

/** Stejné konstanty jako původní DayGraphPan. Rychlost je v minutách za milisekundu. */
export const PAN_SAMPLE_WINDOW_MS = 90
export const PAN_INERTIA_FRICTION = 0.0052
export const PAN_INERTIA_MIN_VELOCITY = 0.012
export const PAN_INERTIA_STOP_VELOCITY = 0.00035

export type PanSample = { t: number; pan: number }

/** Rychlost z posledních 90 ms. Krátký nebo zastavený pohyb vrátí nulu. */
export function velocityFromPanSamples(samples: readonly PanSample[]): number {
  if (samples.length < 2) return 0
  const newest = samples[samples.length - 1]!
  const cutoff = newest.t - PAN_SAMPLE_WINDOW_MS
  let oldest = samples[0]!
  for (const sample of samples) {
    if (sample.t >= cutoff) {
      oldest = sample
      break
    }
  }
  const dt = newest.t - oldest.t
  if (dt < 16) return 0
  return (newest.pan - oldest.pan) / dt
}

/** Jeden snímek dojezdu. Na okraji dne se poloha zastaví a rychlost se neotočí. */
export function stepPanInertia(
  position: number,
  velocity: number,
  dtMs: number,
  windowMinutes: number,
): { position: number; velocity: number; stopped: boolean } {
  const dt = Math.min(32, Math.max(0, dtMs))
  const nextVelocity = velocity * Math.exp(-PAN_INERTIA_FRICTION * dt)
  const unclamped = position + nextVelocity * dt
  const next = clampDayPan(unclamped, windowMinutes)
  return {
    position: next,
    velocity: nextVelocity,
    stopped: next !== unclamped || Math.abs(nextVelocity) < PAN_INERTIA_STOP_VELOCITY,
  }
}

export function seedDayPan(activities: readonly ParsedActivity[], dayStartMs: number, mode: ClockMode, windowMinutes = 240): number {
  const first = activities.find((activity) => activity.type !== 'neznámá') ?? activities[0]
  if (!first) return 0
  const minute = clockMinute(dayStartMs, first.startMs, mode)
  const maxPan = FULL_DAY_MINUTES - windowMinutes
  return Math.max(0, Math.min(maxPan, Math.round(minute - 30)))
}

export function formatWindowLabel(minutes: number, hourUnit: string, minuteUnit: string): string {
  if (minutes >= 60 && minutes % 60 === 0) return `${minutes / 60} ${hourUnit}`
  return `${minutes} ${minuteUnit}`
}

export function groupAxisEvents(events: readonly AxisEvent[]): MarkGroup[] {
  const sorted = [...events].sort((left, right) => left.minute - right.minute || left.kind.localeCompare(right.kind))
  const groups: MarkGroup[] = []
  for (const event of sorted) {
    const last = groups[groups.length - 1]
    if (last && last.minute === event.minute) last.events.push(event)
    else groups.push({ minute: event.minute, events: [event] })
  }
  return groups
}

export function markText(events: readonly AxisEvent[]): string {
  if (events.length === 1 && events[0]?.label) return events[0].label
  if (events.length > 1) {
    const code = events[0]?.code ?? ''
    const sameCountry = code !== '' && events.every((event) => event.code === code && (event.kind === 'start' || event.kind === 'end'))
    if (sameCountry) return `${code} ×${events.length}`
    return `${events.length} udál.`
  }
  const event = events[0]
  if (!event) return ''
  if (event.kind === 'ferry') return '⚓'
  if (event.kind === 'start') return `${event.code} ▶`
  if (event.kind === 'end') return `◀ ${event.code}`
  if (event.kind === 'load') return '▲'
  if (event.kind === 'unload') return '▼'
  return '◆'
}

export function isCountryMark(events: readonly AxisEvent[]): boolean {
  return events.length > 0 && events.every((event) => event.kind === 'start' || event.kind === 'end')
}

type LaneSpan = [number, number]

/** Dvouřadé skládání značek. Když se nevejdou, sousední skupiny se sloučí. */
export function layoutMarks(
  groups: readonly MarkGroup[],
  xOf: (minute: number) => number,
  width: number,
  measure: (events: readonly AxisEvent[]) => { text: string; width: number },
): PlacedMark[] {
  const working = groups.map((group) => ({ minute: group.minute, events: [...group.events] }))
  const place = (items: MarkGroup[]): PlacedMark[] | null => {
    const lanes: [LaneSpan[], LaneSpan[]] = [[], []]
    const placed: PlacedMark[] = []
    for (let index = 0; index < items.length; index += 1) {
      const group = items[index]!
      const pixel = xOf(group.minute)
      const sized = measure(group.events)
      const text = sized.text
      const markWidth = sized.width
      const preferLeft = group.events[0]?.kind === 'end'
        || (items[index + 1] != null && xOf(items[index + 1]!.minute) - pixel < markWidth + 8)
      const candidates = preferLeft ? [pixel - markWidth - 3, pixel + 3] : [pixel + 3, pixel - markWidth - 3]
      let found = false
      for (let lane = 0; lane < 2 && !found; lane += 1) {
        for (const raw of candidates) {
          const left = Math.max(0, Math.min(width - markWidth, raw))
          const clear = lanes[lane]!.every(([start, end]) => left + markWidth + 3 <= start || left >= end + 3)
          if (!clear) continue
          lanes[lane]!.push([left, left + markWidth])
          placed.push({ events: group.events, lane, left, width: markWidth, text })
          found = true
          break
        }
      }
      if (!found) {
        const previous = Math.max(0, index - 1)
        const merged: MarkGroup = {
          minute: items[previous]!.minute,
          events: [...items[previous]!.events, ...group.events],
        }
        const next = items.slice()
        next.splice(previous, 2, merged)
        return place(next)
      }
    }
    return placed
  }
  return place(working) ?? []
}

export type ShortItem = {
  startPx: number
  endPx: number
}

export function clusterShortSegments<T extends ShortItem>(items: readonly T[], gap = CLUSTER_GAP_PX): T[][] {
  const clusters: T[][] = []
  let previousCenter = Number.NEGATIVE_INFINITY
  for (const item of items) {
    const center = (item.startPx + item.endPx) / 2
    const last = clusters[clusters.length - 1]
    if (last && center - previousCenter < gap) last.push(item)
    else clusters.push([item])
    previousCenter = center
  }
  return clusters
}
