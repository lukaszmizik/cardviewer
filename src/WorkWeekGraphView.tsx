/**
 * Graf pracovního týdne a denní detail.
 * Činnosti, značky a režimy berou načtená data karty. Časy sledují UTC nebo místní čas.
 */

import { useState, useEffect, useRef, useMemo } from 'react'
import { fill, useLanguage } from './translations'
import type { DayData, ParsedActivity, ActivityType, CountryMarker } from './workWeekTxtParser'
import {
  TACHO_SYMBOLS,
  type FerryTrainEvent,
  type FaultOrEvent,
  type ManualEntrySegment,
  type OutModeEvent,
  type RecordedGpsLocation,
  type SymbolMap,
  type VehicleLoadUnloadEvent,
} from './TachoTypes'
import { DRIVING_SYMBOL } from './CardLogic'
import {
  addDays,
  clockParts,
  dayStartMs,
  DEFAULT_CLOCK_MODE,
  formatClockDate,
  formatClockDateTime,
  formatWeekRange,
  parseClockDateTime,
  weekStartMs,
  type ClockMode,
} from './lib/clock'
import { DAYS_PER_WEEK, DEFAULT_ZOOM, type ZoomDomain } from './lib/graphGeometry'
import { seedDayPan } from './lib/activityChartLayout'
import { TimeScaleSelect } from './components/TimeScaleSelect'
import { CardInfoTable } from './components/CardInfoTable'
import { buildDayDrivingRows, type DayDrivingActivity, type DayDrivingMark, type DayDrivingTone } from './components/dayDrivingTable'
import { buildFortnightDrivingRow } from './components/fortnightDrivingPanel'
import { buildWeeklyDrivingPanel } from './components/weeklyDrivingPanel'
import { buildWeeklyRestPanel } from './components/weeklyRestPanel'
import { CardHistoryTables } from './components/CardHistoryTables'
import { bestDailyDistance, type DailyDistanceRecord } from './utils/weekDistance'
import { ActivityTimeline } from './components/ActivityTimeline'
import { buildWorkPeriodOverview } from './presentation/workPeriodOverview'
import { GraphSwipeNav } from './components/GraphSwipeNav'
import { CardCalendar } from './components/CardCalendar'
import { googleMapsUrl } from './lib/mapsLink'
import { buildOutModeGraphModel, latestActivityEndMs } from './lib/outModeGraph'
import type { DriverCardData } from './types/tacho'

function manualSegmentMs(
  segment: { day: number; month: number; year: number; hour: number; minute: number; recordedAtUtc?: number },
  mode: ClockMode,
): number {
  if (segment.recordedAtUtc != null) return segment.recordedAtUtc
  const pad = (n: number) => String(n).padStart(2, '0')
  return parseClockDateTime(`${pad(segment.hour)}:${pad(segment.minute)}`, `${pad(segment.day)}.${pad(segment.month)}.${segment.year}`, mode)
}

const ACTIVITY_SYMBOL: Record<ActivityType, string> = {
  řízení: DRIVING_SYMBOL,
  práce: '\u005a',
  pohotovost: '\u0058',
  odpočinek: '\u0059',
  'odpočinek>24h': '\u0059',
  'odpočinek>45h': '\u0059',
  neznámá: '?',
}

const ACTIVITY_STYLE: Record<ActivityType, { color: string; ink: string }> = {
  řízení: { color: '#bc2041', ink: '#ffffff' },
  práce: { color: '#c6a12e', ink: '#192833' },
  pohotovost: { color: '#ce7796', ink: '#ffffff' },
  odpočinek: { color: '#34804e', ink: '#ffffff' },
  'odpočinek>24h': { color: '#60a5fa', ink: '#ffffff' },
  'odpočinek>45h': { color: '#4486df', ink: '#ffffff' },
  neznámá: { color: '#d5dee6', ink: '#3d5160' },
}

function createEmptyDay(dayStartMs: number, dayNames: string[], mode: ClockMode): DayData {
  const parts = clockParts(dayStartMs, mode)
  return {
    dayLabel: dayNames[parts.weekday] ?? '',
    dateStr: formatClockDate(dayStartMs, mode),
    dateUtc: dayStartMs,
    activities: [],
  }
}

const ACTIVITY_LABELS: Record<string, string> = {
  REST: 'odpočinek',
  WORK: 'práce',
  AVAILABILITY: 'pohotovost',
  DRIVING: 'řízení',
  UNKNOWN: 'neznámá činnost',
  START_COUNTRY: 'výchozí země',
  END_COUNTRY: 'cílová země',
}

const ACTIVITY_TYPE_LABELS: Record<ActivityType, string> = {
  řízení: 'řízení',
  práce: 'práce',
  pohotovost: 'pohotovost',
  odpočinek: 'odpočinek',
  'odpočinek>24h': 'odpoč. 24h–45h',
  'odpočinek>45h': 'odpoč. ≥45h',
  neznámá: 'neznámá',
}

function graphActivityKind(type: ActivityType): DayDrivingActivity['kind'] {
  if (type === 'řízení') return 'driving'
  if (type === 'práce') return 'work'
  if (type === 'pohotovost') return 'availability'
  if (type === 'neznámá') return 'unknown'
  return 'rest'
}

function DayDrivingTable({ days, dayStartUtc, dayEndUtc, clockMode }: { days: DayData[]; dayStartUtc: number; dayEndUtc: number; clockMode: ClockMode }) {
  const { t } = useLanguage()
  const activities: DayDrivingActivity[] = days.flatMap((day) => day.activities.map((activity, index) => ({
    id: `${day.dateUtc}:${activity.startMs}:${activity.endMs}:${index}`,
    kind: graphActivityKind(activity.type),
    startUtc: activity.startMs,
    endUtc: activity.endMs,
    isCrew: activity.isCrew === true,
  })))
  const rows = buildDayDrivingRows({
    activities,
    dayStartUtc,
    dayEndUtc,
    clockMode,
    text: t.workWeek.dayDriving,
    hourUnit: t.workWeek.hourUnit,
    minuteUnit: t.workWeek.minuteUnit,
  })
  return (
    <section className="day-driving-panel" aria-label={t.workWeek.drivingAssessment}>
      {rows.map((row, index) => (
        <div className="day-driving-row" key={`${row.label}:${index}`} data-rule={row.rule ?? undefined}>
          <div className="day-driving-label">{row.label}</div>
          <div className="day-driving-body">
            {row.presentation === 'status' && row.tone != null ? (
              row.mark != null ? (
                <div className="day-driving-headline">
                  <p className="day-driving-primary">{row.primary}</p>
                  <p className={`day-driving-status day-driving-status-${row.tone}${row.mark === 'open' ? ' day-driving-status-open' : ''}`}>
                    <StatusIcon tone={row.tone} mark={row.mark} />
                    <span>{row.statusText}</span>
                  </p>
                </div>
              ) : (
                <p className={`day-driving-status day-driving-status-${row.tone}`}>
                  <StatusIcon tone={row.tone} mark={null} />
                  <span>{row.statusText ?? row.primary}</span>
                </p>
              )
            ) : (
              <p className={row.presentation === 'note' ? 'day-driving-note' : 'day-driving-primary'}>{row.primary}</p>
            )}
            {row.detail != null ? <p className="day-driving-detail">{row.detail}</p> : null}
          </div>
        </div>
      ))}
    </section>
  )
}

function WeeklyDrivingPanel({ days, dayEndUtc }: { days: DayData[]; dayEndUtc: number }) {
  const { t } = useLanguage()
  const activities = days.flatMap((day) =>
    day.activities.map((activity, index) => ({
      id: `${day.dateUtc}:${activity.startMs}:${activity.endMs}:${index}`,
      kind: graphActivityKind(activity.type),
      startUtc: activity.startMs,
      endUtc: activity.endMs,
      durationMinutes: Math.round((activity.endMs - activity.startMs) / 60_000),
      slot: 1 as const,
    })),
  )
  const panel = buildWeeklyDrivingPanel({
    activities,
    dayEndUtc,
    text: t.workWeek.weeklyDriving,
    hourUnit: t.workWeek.hourUnit,
    minuteUnit: t.workWeek.minuteUnit,
  })
  const width = `${Math.round(panel.fill * 1000) / 10}%`
  return (
    <section className="weekly-driving-panel" aria-label={panel.title}>
      <h3 className="weekly-driving-title">{panel.title}</h3>
      <p className="weekly-driving-range">{panel.rangeText}</p>
      <p className="weekly-driving-value">{panel.valueText}</p>
      <div
        className="weekly-driving-track"
        role="meter"
        aria-valuemin={0}
        aria-valuemax={56}
        aria-valuenow={Math.round((panel.result.drivingMs / 3_600_000) * 100) / 100}
        aria-valuetext={panel.valueText}
      >
        <div className={`weekly-driving-fill weekly-driving-fill-${panel.tone}`} style={{ width }} />
      </div>
      <p className="weekly-driving-limit">{t.workWeek.limit56h}</p>
      {panel.notes.map((note) => (
        <p className={note === t.workWeek.weeklyDriving.overNote ? 'weekly-driving-warning' : 'weekly-driving-note'} key={note}>
          {note}
        </p>
      ))}
    </section>
  )
}

function FortnightDrivingRow({ days, dayEndUtc }: { days: DayData[]; dayEndUtc: number }) {
  const { t } = useLanguage()
  const activities = days.flatMap((day) =>
    day.activities.map((activity, index) => ({
      id: `${day.dateUtc}:${activity.startMs}:${activity.endMs}:${index}`,
      kind: graphActivityKind(activity.type),
      startUtc: activity.startMs,
      endUtc: activity.endMs,
      durationMinutes: Math.round((activity.endMs - activity.startMs) / 60_000),
      slot: 1 as const,
    })),
  )
  const row = buildFortnightDrivingRow({
    activities,
    dayEndUtc,
    text: t.workWeek.fortnightDriving,
    hourUnit: t.workWeek.hourUnit,
    minuteUnit: t.workWeek.minuteUnit,
  })
  return (
    <section className="fortnight-driving-row" aria-label={row.title}>
      <h3 className="fortnight-driving-title">{row.title}</h3>
      <p className="fortnight-driving-range">{row.rangeText}</p>
      <p className="fortnight-driving-value">{row.valueText}</p>
      <p className="fortnight-driving-limit">{t.workWeek.limit90h}</p>
      <p className={`fortnight-driving-status fortnight-driving-status-${row.tone}`}>{row.statusText}</p>
      {row.notes.map((note) => (
        <p className="fortnight-driving-note" key={note}>
          {note}
        </p>
      ))}
    </section>
  )
}

function WeeklyRestPanel({ days, weekStartUtc, clockMode }: { days: DayData[]; weekStartUtc: number; clockMode: ClockMode }) {
  const { t } = useLanguage()
  const activities = days.flatMap((day) =>
    day.activities.map((activity, index) => ({
      id: `${day.dateUtc}:${activity.startMs}:${activity.endMs}:${activity.slot ?? 1}:${index}`,
      kind: graphActivityKind(activity.type),
      startUtc: activity.startMs,
      endUtc: activity.endMs,
      durationMinutes: activity.durationMinutes,
      isManualEntry: activity.isManualEntry === true,
      isCrew: activity.isCrew === true,
      slot: activity.slot ?? 1,
    })),
  )
  const panel = buildWeeklyRestPanel({
    activities,
    displayedWeekStartUtc: weekStartUtc,
    clockMode,
    text: t.workWeek.weeklyRest,
    hourUnit: t.workWeek.hourUnit,
    minuteUnit: t.workWeek.minuteUnit,
  })
  return (
    <section className="weekly-rest-panel" aria-label={panel.title}>
      <h3 className="weekly-rest-title">{panel.title}</h3>
      <p className="weekly-rest-note">{panel.basisText}</p>
      <p className="weekly-rest-note">{panel.historyNote}</p>
      <h4 className="weekly-rest-section">{t.workWeek.decisiveRests}</h4>
      {panel.emptyRestsText != null ? <p className="weekly-rest-note">{panel.emptyRestsText}</p> : null}
      {panel.rests.map((rest) => (
        <div className="weekly-rest-block" key={rest.sourceNodeId}>
          <p className="weekly-rest-line">{rest.summary}</p>
          {rest.assignmentText != null ? <p className="weekly-rest-note">{rest.assignmentText}</p> : null}
          {rest.noCompensationText != null ? <p className="weekly-rest-note">{rest.noCompensationText}</p> : null}
          {rest.compensation != null ? (
            <>
              <p className="weekly-rest-line">{rest.compensation.requiredText}</p>
              <p className="weekly-rest-status" data-status={rest.compensation.status}>
                {rest.compensation.statusText}
              </p>
              {rest.compensation.takenLines.map((line) => (
                <p className="weekly-rest-line" key={line}>
                  {line}
                </p>
              ))}
              {rest.compensation.uncertaintyText != null ? <p className="weekly-rest-note">{rest.compensation.uncertaintyText}</p> : null}
            </>
          ) : null}
        </div>
      ))}
      <h4 className="weekly-rest-section">{panel.snapshotTitle}</h4>
      <p className="weekly-rest-note">{panel.snapshotNote}</p>
      {panel.snapshotEmptyText != null ? <p className="weekly-rest-note">{panel.snapshotEmptyText}</p> : null}
      {panel.snapshotItems.map((item) => (
        <div className="weekly-rest-snapshot" key={item.obligationId}>
          <p className="weekly-rest-line">{item.summary}</p>
          <p className="weekly-rest-line">{item.requiredText}</p>
          <p className="weekly-rest-status" data-status={item.status}>
            {item.statusText}
          </p>
        </div>
      ))}
      <h4 className="weekly-rest-section">{panel.outlookTitle}</h4>
      {panel.outlook == null ? (
        <p className="weekly-rest-note">{t.workWeek.noCompensationDue}</p>
      ) : (
        <>
          <p className="weekly-rest-line">{panel.outlook.remainingText}</p>
          {panel.outlook.nearestDeadlineText != null ? <p className="weekly-rest-line">{panel.outlook.nearestDeadlineText}</p> : null}
          <p className="weekly-rest-note">{panel.outlook.attachmentText}</p>
          {panel.outlook.combinationText != null ? <p className="weekly-rest-note">{panel.outlook.combinationText}</p> : null}
          <p className="weekly-rest-note">{panel.outlook.cautionText}</p>
        </>
      )}
    </section>
  )
}

function StatusIcon({ tone, mark }: { tone: DayDrivingTone; mark: DayDrivingMark | null }) {
  if (mark === 'alarm') {
    return (
      <svg className="day-driving-status-icon" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3.6 5.1 5.5 6.8M12.4 5.1 10.5 6.8" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        <circle cx="8" cy="9.2" r="4.1" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M8 7.3v2.1l1.4.9" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (mark === 'open') return null
  if (tone === 'clear') {
    return (
      <svg className="day-driving-status-icon" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3.5 8.2 6.4 11.1 12.5 4.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (tone === 'caution') {
    return (
      <svg className="day-driving-status-icon" viewBox="0 0 16 16" aria-hidden="true">
        <path d="M8 2.2 14.2 13.2H1.8L8 2.2Z" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
        <path d="M8 6.2v3.3" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="8" cy="11.4" r="0.7" fill="currentColor" />
      </svg>
    )
  }
  if (tone === 'exceeded') {
    return (
      <svg className="day-driving-status-icon" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.4" />
        <path d="M8 4.8v3.6" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        <circle cx="8" cy="10.8" r="0.7" fill="currentColor" />
      </svg>
    )
  }
  return (
    <svg className="day-driving-status-icon" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.4 8h5.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

function formatDuration(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${h}:${String(m).padStart(2, '0')}`
}

export type Card2GraphData = {
  days: DayData[]
  countryMarkers: CountryMarker[]
  manualEntryBuffer?: ManualEntrySegment[]
  lastWithdrawalUtc?: number | null
}

export type WorkWeekGraphViewProps = {
  days: DayData[]
  countryMarkers: CountryMarker[]
  manualEntryBuffer?: ManualEntrySegment[]
  lastWithdrawalUtc?: number | null
  card2Data?: Card2GraphData
  loadUnloadEvents?: VehicleLoadUnloadEvent[]
  ferryTrainEvents?: FerryTrainEvent[]
  outModeEvents?: OutModeEvent[]
  recordedGpsLocations?: RecordedGpsLocation[]
  faultsAndEvents?: FaultOrEvent[]
  symbolMap?: SymbolMap | null
  onResetLoadUnload?: () => void
  embedded?: boolean
  onClose: () => void
  clockMode?: ClockMode
  onClockModeChange?: (mode: ClockMode) => void
  card?: DriverCardData | null
  initialFocusedDayUtc?: number | null
  /** Pevný začátek zobrazeného týdne. Prázdný seznam dní pak kreslí stejnou osu. */
  initialWeekStartMs?: number | null
  /** Oznámí změnu týdne z navigace tohoto grafu. Bez callbacku zůstává ovládání místní. */
  onDisplayedWeekChange?: (weekStartMs: number) => void
  /** Panel týdenních odpočinků. Ve Vieweru zůstává zapnutý, simulátor ho může skrýt. */
  showWeeklyRestPanel?: boolean
  /** Položka legendy s nejvyšším denním nájezdem. Ve Vieweru zůstává. */
  showDailyDistance?: boolean
  /** Přepínač směn. Ve Vieweru zůstává. */
  showShiftToggle?: boolean
  /** Doplněk titulku, například rozlišení šachty. */
  headingNote?: string
}

const FERRY_TRAIN_SYMBOL_ID = 49

const LOAD_UNLOAD_SYMBOL_ID: Record<VehicleLoadUnloadEvent['type'], number> = {
  load: 52,
  unload: 53,
  both: 54,
}

function tachoSymbol(symbolMap: SymbolMap | null | undefined, id: number): string {
  return symbolMap?.[id] || TACHO_SYMBOLS[id] || ''
}

function formatTimestamp(ms: number, mode: ClockMode): string {
  return formatClockDateTime(ms, mode)
}

function formatSlot(act: ParsedActivity, template: string): string {
  return act.slot === 2 ? fill(template, { slot: 2 }) : ''
}

function formatRegistration(act: ParsedActivity, template: string): string {
  return act.registration ? fill(template, { plate: act.registration }) : ''
}

function formatTimeRange(startMs: number, endMs: number, mode: ClockMode): string {
  const a = clockParts(startMs, mode)
  const b = clockParts(endMs, mode)
  const sameDay = a.day === b.day && a.month === b.month && a.year === b.year
  if (sameDay) {
    return `${formatClockDateTime(startMs, mode)}–${formatClockDateTime(endMs, mode).slice(-5)}`
  }
  return `${formatTimestamp(startMs, mode)}–${formatTimestamp(endMs, mode)}`
}

function WorkWeekGraphLegend({
  t,
  distanceRecord,
  clockMode,
  showDailyDistance = true,
}: {
  t: { workWeek: { legendRest45h: string; legendRest24h: string; manualEntryLabel: string; outModeLegendLine: string; crewMode: string; mostKmPerDay: string; km: string } }
  distanceRecord: DailyDistanceRecord | null
  clockMode: ClockMode
  showDailyDistance?: boolean
}) {
  const { locale } = useLanguage()
  return (
    <div className="work-week-graph-legend">
      {(Object.entries(ACTIVITY_STYLE) as [ActivityType, { color: string; ink: string }][]).map(
        ([type, { color, ink }]) => {
          const legendLabel =
            type === 'odpočinek>45h'
              ? t.workWeek.legendRest45h
              : type === 'odpočinek>24h'
                ? t.workWeek.legendRest24h
                : null
          return (
            <span key={type} className="work-week-graph-legend-item">
              <span className="act-legend-swatch" style={{ background: color, color: ink }}>
                {type !== 'neznámá' && <span className="tacho-icon">{ACTIVITY_SYMBOL[type]}</span>}
              </span>
              <span className="work-week-graph-legend-label">
                {ACTIVITY_TYPE_LABELS[type]}
                {legendLabel ? ` ${legendLabel}` : ''}
              </span>
            </span>
          )
        },
      )}
      <span className="work-week-graph-legend-item">
        <i className="act-manual-key" />
        <span className="work-week-graph-legend-label">{t.workWeek.manualEntryLabel}</span>
      </span>
      <span className="work-week-graph-legend-item">
        <i className="act-mode-key is-crew" />
        <span className="work-week-graph-legend-label">{t.workWeek.crewMode}</span>
      </span>
      <span className="work-week-graph-legend-item">
        <i className="act-mode-key is-out" />
        <span className="work-week-graph-legend-label">{t.workWeek.outModeLegendLine}</span>
      </span>
      <span className="work-week-graph-legend-item">
        <span className="act-mark is-country act-legend-country">CZ ▶</span>
      </span>
      {showDailyDistance && (
      <span className="work-week-graph-legend-item">
        <span className="work-week-graph-legend-trophy" aria-hidden="true">🏆</span>
        <span className="work-week-graph-legend-label">
          {t.workWeek.mostKmPerDay}{' '}
          {distanceRecord
            ? `${formatClockDate(distanceRecord.dayStartMs, clockMode)} · ${new Intl.NumberFormat(locale).format(distanceRecord.kilometers)} ${t.workWeek.km}`
            : '—'}
        </span>
      </span>
      )}
    </div>
  )
}

type GraphBlockProps = {
  days: DayData[]
  countryMarkers: CountryMarker[]
  loadUnloadEvents?: VehicleLoadUnloadEvent[]
  ferryTrainEvents?: FerryTrainEvent[]
  outModeEvents?: OutModeEvent[]
  symbolMap?: SymbolMap | null
  displayWeekStartMs: number
  blockId: string
  title?: string
  dayNames: string[]
  clockMode: ClockMode
  card?: DriverCardData | null
  detailActive: boolean
  singleDayUtc?: number
  zoomDomain?: ZoomDomain
  onDayOpen?: (dateUtc: number) => void
  showFooter?: boolean
  workShifts?: readonly { index: number; startUtc: number; endUtc: number }[]
  showShifts?: boolean
  onWindowChange?: (windowMinutes: number, panMinute: number) => void
}

const NARROW_VIEWPORT_QUERY = '(max-width: 720px)'
function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia(NARROW_VIEWPORT_QUERY).matches : false,
  )
  useEffect(() => {
    const media = window.matchMedia(NARROW_VIEWPORT_QUERY)
    const onChange = () => setNarrow(media.matches)
    onChange()
    media.addEventListener('change', onChange)
    return () => media.removeEventListener('change', onChange)
  }, [])
  return narrow
}

function GraphBlock({
  days,
  countryMarkers,
  loadUnloadEvents = [],
  ferryTrainEvents = [],
  outModeEvents = [],
  symbolMap,
  displayWeekStartMs,
  blockId,
  title,
  dayNames,
  clockMode,
  card,
  detailActive,
  singleDayUtc,
  zoomDomain: zoomDomainProp,
  onDayOpen,
  showFooter = true,
  workShifts = [],
  showShifts = false,
  onWindowChange,
}: GraphBlockProps) {
  const dayMap = useMemo(() => {
    const map = new Map<number, DayData>()
    for (const day of days) map.set(day.dateUtc, day)
    return map
  }, [days])

  const visibleDays = useMemo(() => {
    const next: DayData[] = []
    if (singleDayUtc != null) {
      next.push(dayMap.get(singleDayUtc) ?? createEmptyDay(singleDayUtc, dayNames, clockMode))
    } else {
      for (let index = 0; index < DAYS_PER_WEEK; index += 1) {
        const dayStart = addDays(displayWeekStartMs, index, clockMode)
        next.push(dayMap.get(dayStart) ?? createEmptyDay(dayStart, dayNames, clockMode))
      }
    }
    return next
  }, [dayMap, singleDayUtc, dayNames, clockMode, displayWeekStartMs])

  const recordEndUtc = useMemo(
    () =>
      latestActivityEndMs(days) ??
      (outModeEvents.length > 0 ? Math.max(...outModeEvents.map((event) => event.minuteStartUtc)) : null),
    [days, outModeEvents],
  )
  const outModeModel = useMemo(
    () => buildOutModeGraphModel(outModeEvents, recordEndUtc),
    [outModeEvents, recordEndUtc],
  )

  return (
    <div className="work-week-graph-block" data-block={blockId}>
      {title != null && <h3 className="work-week-graph-block-title">{title}</h3>}
      <ActivityTimeline
        days={visibleDays}
        clockMode={clockMode}
        dayNames={dayNames}
        zoom={zoomDomainProp ?? DEFAULT_ZOOM}
        countryMarkers={countryMarkers}
        loadUnloadEvents={loadUnloadEvents}
        ferryTrainEvents={ferryTrainEvents}
        outModel={outModeModel}
        workShifts={workShifts}
        showShifts={showShifts}
        symbolMap={symbolMap}
        daily={singleDayUtc != null}
        onDayOpen={onDayOpen}
        detailActive={detailActive}
        onWindowChange={onWindowChange}
      />
      {showFooter && card && <CardInfoTable card={card} clockMode={clockMode} />}
      {showFooter && card && (
        <CardHistoryTables card={card} weekStartMs={displayWeekStartMs} clockMode={clockMode} />
      )}
    </div>
  )
}

function formatFaultTime(ms: number, mode: ClockMode): string {
  return formatClockDateTime(ms, mode)
}

function DayGraphRecordTables({
  day,
  rangeStartUtc,
  rangeEndUtc,
  manualEntryBuffer,
  lastWithdrawalUtc,
  loadUnloadEvents,
  ferryTrainEvents,
  outModeEvents,
  recordedGpsLocations,
  symbolMap,
  clockMode,
}: {
  day: DayData | undefined
  rangeStartUtc: number
  rangeEndUtc: number
  manualEntryBuffer?: ManualEntrySegment[]
  lastWithdrawalUtc?: number | null
  loadUnloadEvents: VehicleLoadUnloadEvent[]
  ferryTrainEvents: FerryTrainEvent[]
  outModeEvents: OutModeEvent[]
  recordedGpsLocations: RecordedGpsLocation[]
  symbolMap?: SymbolMap | null
  clockMode: ClockMode
}) {
  const { t } = useLanguage()
  const inRange = (ms: number) => ms >= rangeStartUtc && ms < rangeEndUtc
  const activities = (day?.activities ?? []).filter((act) => act.endMs > rangeStartUtc && act.startMs < rangeEndUtc)
  const manualSegments = (manualEntryBuffer ?? []).filter((seg) => inRange(manualSegmentMs(seg, clockMode)))
  const withdrawalVisible = lastWithdrawalUtc != null && inRange(lastWithdrawalUtc)
  const visibleLoadUnload = loadUnloadEvents.filter((event) => inRange(event.minuteStartUtc))
  const visibleFerry = ferryTrainEvents.filter((event) => inRange(event.minuteStartUtc))
  const visibleOutMode = outModeEvents.filter((event) => inRange(event.minuteStartUtc))
  const tachoActivities = activities.filter((act) => !act.isManualEntry).sort((left, right) => left.startMs - right.startMs)
  const showRecords =
    tachoActivities.length > 0 ||
    manualSegments.length > 0 ||
    withdrawalVisible ||
    visibleLoadUnload.length > 0 ||
    visibleFerry.length > 0 ||
    visibleOutMode.length > 0
  const locations = recordedGpsLocations.filter((record) => inRange(record.minuteStartUtc)).sort((left, right) => left.minuteStartUtc - right.minuteStartUtc)
  const manualColumnEmpty =
    manualSegments.length === 0 && !withdrawalVisible && visibleLoadUnload.length === 0 && visibleFerry.length === 0 && visibleOutMode.length === 0

  return (
    <>
      {showRecords && (
        <div className="work-week-graph-table-wrapper">
          <table className="work-week-graph-table">
            <thead>
              <tr>
                <th>{t.workWeek.manualRecordsTitle}</th>
                <th>{t.workWeek.tachographRecordsTitle}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="work-week-graph-table-cell">
                  {withdrawalVisible && lastWithdrawalUtc != null && (
                    <div className="work-week-graph-manual-item">
                      <strong>{t.workWeek.lastWithdrawalLabel}</strong>{' '}
                      {formatTimestamp(lastWithdrawalUtc, clockMode)}
                    </div>
                  )}
                  {manualSegments.length > 0 && (
                    <>
                      <strong>{t.workWeek.manualDataLabel}</strong>
                      <div className="work-week-graph-manual-list">
                        {(() => {
                          type ManualRow =
                            | { kind: 'country'; ms: number; seg: ManualEntrySegment }
                            | { kind: 'activity'; ms: number; act: ParsedActivity }
                          const rows: ManualRow[] = []
                          for (const seg of manualSegments) {
                            if (seg.activityId !== 'START_COUNTRY' && seg.activityId !== 'END_COUNTRY') continue
                            rows.push({ kind: 'country', ms: manualSegmentMs(seg, clockMode), seg })
                          }
                          for (const act of activities) {
                            if (!act.isManualEntry) continue
                            rows.push({ kind: 'activity', ms: act.startMs, act })
                          }
                          rows.sort((left, right) => left.ms - right.ms || (left.kind === 'country' ? 0 : 1) - (right.kind === 'country' ? 0 : 1))
                          return rows.map((row, index) => {
                            if (row.kind === 'country') {
                              const label = t.workWeek.activityLabels[row.seg.activityId] ?? ACTIVITY_LABELS[row.seg.activityId] ?? row.seg.activityId
                              return (
                                <div key={`country-${row.ms}-${index}`} className="work-week-graph-manual-item">
                                  {formatTimestamp(row.ms, clockMode)} | <em>{label}</em> {t.workWeek.shiftMarkerLabel}{row.seg.countryCode && ` ${row.seg.countryCode}`}{row.seg.isManualEntry && ' [M]'}
                                </div>
                              )
                            }
                            const label = (t.workWeek.activityTypes as Record<string, string>)[row.act.type] ?? ACTIVITY_TYPE_LABELS[row.act.type] ?? row.act.type
                            return (
                              <div key={`act-${row.act.startMs}-${row.act.endMs}-${index}`} className="work-week-graph-manual-item">
                                {formatTimeRange(row.act.startMs, row.act.endMs, clockMode)} | {label} ({formatDuration(row.act.durationMinutes)}){formatRegistration(row.act, t.workWeek.registrationMark)}{formatSlot(row.act, t.workWeek.slotMarker)} [M]
                              </div>
                            )
                          })
                        })()}
                      </div>
                    </>
                  )}
                  {visibleLoadUnload.length > 0 && (
                    <>
                      <strong>{t.workWeek.loadUnloadSection}</strong>
                      <div className="work-week-graph-manual-list">
                        {visibleLoadUnload.map((ev, i) => {
                          const label = ev.type === 'load' ? t.manualEntry.load : ev.type === 'unload' ? t.manualEntry.unload : t.manualEntry.loadUnload
                          const symbol = tachoSymbol(symbolMap, LOAD_UNLOAD_SYMBOL_ID[ev.type])
                          return (
                            <div key={i} className="work-week-graph-manual-item">
                              {formatTimestamp(ev.minuteStartUtc, clockMode)} |{' '}
                              {symbol ? <span className="tacho-icon">{symbol}</span> : null} <em>{label}</em>
                              {ev.gpsLocation ? ` (${ev.gpsLocation})` : ''}
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}
                  {visibleFerry.length > 0 && (
                    <>
                      <strong>{t.workWeek.ferryTrainSection}</strong>
                      <div className="work-week-graph-manual-list">
                        {visibleFerry.map((ev, i) => {
                          const label = ev.type === 'activation' ? 'trajekt' : 'konec trajektu'
                          const symbol = tachoSymbol(symbolMap, FERRY_TRAIN_SYMBOL_ID)
                          return (
                            <div key={i} className="work-week-graph-manual-item">
                              {formatTimestamp(ev.minuteStartUtc, clockMode)} |{' '}
                              {symbol ? <span className="tacho-icon">{symbol}</span> : null} <em>{label}</em>
                              {ev.gpsLocation ? ` (${ev.gpsLocation})` : ''}
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}
                  {visibleOutMode.length > 0 && (
                    <>
                      <strong>{t.workWeek.outModeSection}</strong>
                      <div className="work-week-graph-manual-list">
                        {visibleOutMode.map((ev, i) => {
                          const label = ev.type === 'activation' ? t.workWeek.activation : t.workWeek.deactivation
                          return (
                            <div key={i} className="work-week-graph-manual-item">
                              {formatTimestamp(ev.minuteStartUtc, clockMode)} | <em>{label}</em>{ev.gpsLocation ? ` (${ev.gpsLocation})` : ''}
                            </div>
                          )
                        })}
                      </div>
                    </>
                  )}
                  {manualColumnEmpty && <span className="work-week-graph-table-empty">—</span>}
                </td>
                <td className="work-week-graph-table-cell">
                  {tachoActivities.length === 0 ? (
                    <span className="work-week-graph-table-empty">—</span>
                  ) : (
                    <div className="work-week-graph-manual-list">
                      {tachoActivities.map((act, index) => {
                        const label = (t.workWeek.activityTypes as Record<string, string>)[act.type] ?? ACTIVITY_TYPE_LABELS[act.type] ?? act.type
                        return (
                          <div key={`${act.startMs}-${act.endMs}-${index}`} className="work-week-graph-manual-item">
                            {formatTimeRange(act.startMs, act.endMs, clockMode)} | {label} ({formatDuration(act.durationMinutes)}){formatRegistration(act, t.workWeek.registrationMark)}{formatSlot(act, t.workWeek.slotMarker)}
                            {act.isCrew && !act.isManualEntry && (
                              <span className="crew-mode-dot" title={t.workWeek.crewMode} aria-label={t.workWeek.crewMode} />
                            )}
                          </div>
                        )
                      })}
                    </div>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      {locations.length > 0 && (
        <div className="work-week-graph-table-wrapper">
          <table className="work-week-graph-table">
            <thead>
              <tr>
                <th colSpan={2}>{t.workWeek.recordedLocationsTitle}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td colSpan={2} className="work-week-graph-table-cell">
                  <div className="work-week-graph-manual-list">
                    {locations.map((record, index) => {
                      const mapsUrl = googleMapsUrl({
                        latitude: record.latitude,
                        longitude: record.longitude,
                        countryCode: record.countryCode,
                        label: record.gpsLocation,
                      })
                      return (
                        <div key={index} className="work-week-graph-manual-item recorded-location-row">
                          {mapsUrl && (
                            <a
                              className="recorded-location-map-link"
                              href={mapsUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title={t.workWeek.openInMaps}
                              aria-label={fill(t.workWeek.openLocationInMaps, { place: record.gpsLocation })}
                            >
                              📍
                            </a>
                          )}
                          <span className="recorded-location-text">
                            {formatTimestamp(record.minuteStartUtc, clockMode)} | {record.gpsLocation} |{' '}
                            {record.recordType ? (t.workWeek.recordedLocationTypes[record.recordType] ?? record.recordType) : '—'}
                          </span>
                        </div>
                      )
                    })}
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

export function WorkWeekGraphView({ days, countryMarkers, manualEntryBuffer, lastWithdrawalUtc, card2Data, loadUnloadEvents = [], ferryTrainEvents = [], outModeEvents = [], recordedGpsLocations = [], faultsAndEvents = [], symbolMap, onResetLoadUnload, embedded = false, onClose, clockMode = DEFAULT_CLOCK_MODE, onClockModeChange, card, initialFocusedDayUtc = null, initialWeekStartMs = null, onDisplayedWeekChange, showWeeklyRestPanel = true, showDailyDistance = true, showShiftToggle = true, headingNote }: WorkWeekGraphViewProps) {
  const { t } = useLanguage()
  const narrowViewport = useNarrowViewport()
  const dayNames = t.workWeek.dayNames
  const getInitialWeekStart = () => {
    if (initialWeekStartMs != null) return initialWeekStartMs
    if (days.length > 0) return weekStartMs(days[days.length - 1]!.dateUtc, clockMode)
    return weekStartMs(Date.now(), clockMode)
  }
  const [displayWeekStartMs, setDisplayWeekStartMs] = useState(getInitialWeekStart)
  const [detailActive, setDetailActive] = useState(false)
  const [showShifts, setShowShifts] = useState(false)
  // Živý výřez dne. Zápis do ref nepřekreslí tabulky ani přepočet karty.
  const dayWindowRef = useRef({ windowMinutes: 240, panMinute: 0 })
  const dayZoom: ZoomDomain = {
    startMinute: dayWindowRef.current.panMinute,
    endMinute: dayWindowRef.current.panMinute + dayWindowRef.current.windowMinutes,
  }
  const workShifts = useMemo(
    () => (card ? buildWorkPeriodOverview(card).periods.map((period) => ({
      index: period.index,
      startUtc: period.startUtc,
      endUtc: period.endUtc,
    })) : []),
    [card],
  )
  const [focusedDayUtc, setFocusedDayUtc] = useState<number | null>(initialWeekStartMs != null ? null : initialFocusedDayUtc)
  const [cardOverviewOpen, setCardOverviewOpen] = useState(false)
  const inspectActive = detailActive && !narrowViewport
  const distanceRecord = useMemo(
    () => bestDailyDistance(card?.vehicleUses ?? [], displayWeekStartMs, clockMode),
    [card, displayWeekStartMs, clockMode],
  )

  const focusedDayRef = useRef(focusedDayUtc)
  focusedDayRef.current = focusedDayUtc

  useEffect(() => {
    if (initialFocusedDayUtc == null) return
    const day = dayStartMs(initialFocusedDayUtc, clockMode)
    setFocusedDayUtc(day)
    setDisplayWeekStartMs(weekStartMs(day, clockMode))
  }, [initialFocusedDayUtc, clockMode])

  useEffect(() => {
    if (initialWeekStartMs != null) {
      setDisplayWeekStartMs(initialWeekStartMs)
      const current = focusedDayRef.current
      if (current != null) {
        const day = dayStartMs(current, clockMode)
        if (day !== current) setFocusedDayUtc(day)
      }
      return
    }
    const current = focusedDayRef.current
    if (current != null) {
      const day = dayStartMs(current, clockMode)
      if (day !== current) setFocusedDayUtc(day)
      setDisplayWeekStartMs(weekStartMs(day, clockMode))
      return
    }
    setDisplayWeekStartMs(getInitialWeekStart())
  }, [days, clockMode, initialWeekStartMs])

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      if (document.querySelector('dialog[open]')) return
      if (cardOverviewOpen) {
        setCardOverviewOpen(false)
        event.preventDefault()
        return
      }
      if (focusedDayUtc != null) {
        setFocusedDayUtc(null)
        event.preventDefault()
        return
      }
      setDetailActive(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [cardOverviewOpen, focusedDayUtc])

  const showWeek = (weekStart: number) => {
    setDisplayWeekStartMs(weekStart)
    onDisplayedWeekChange?.(weekStart)
  }
  const goPrevWeek = () => showWeek(addDays(displayWeekStartMs, -7, clockMode))
  const goNextWeek = () => showWeek(addDays(displayWeekStartMs, 7, clockMode))
  const goToday = () => showWeek(weekStartMs(Date.now(), clockMode))

  const dayBounds = useMemo(() => {
    if (days.length === 0) return null
    let first = days[0]!.dateUtc
    let last = days[0]!.dateUtc
    for (const day of days) {
      if (day.dateUtc < first) first = day.dateUtc
      if (day.dateUtc > last) last = day.dateUtc
    }
    return { first, last }
  }, [days])

  function focusDay(dateUtc: number) {
    const day = dayStartMs(dateUtc, clockMode)
    const match = days.find((item) => item.dateUtc === day)
    dayWindowRef.current = {
      windowMinutes: 240,
      panMinute: seedDayPan(match?.activities ?? [], day, clockMode),
    }
    setFocusedDayUtc(day)
    setDisplayWeekStartMs(weekStartMs(day, clockMode))
  }

  const overlayClass = embedded ? 'work-week-graph-overlay is-embedded' : 'work-week-graph-overlay'

  if (days.length === 0 && initialWeekStartMs == null) {
    return (
      <div className={overlayClass} data-week-start={displayWeekStartMs} data-clock-mode={clockMode} onClick={embedded ? undefined : onClose}>
        <div className="work-week-graph-window" onClick={(e) => e.stopPropagation()}>
          {!embedded && <button type="button" className="work-week-graph-close" onClick={onClose}>×</button>}
          {loadUnloadEvents.length > 0 && onResetLoadUnload && (
            <button type="button" className="work-week-graph-reset" onClick={onResetLoadUnload} title={t.workWeek.resetLoadUnloadTitle}>
              {t.workWeek.resetLoadUnload}
            </button>
          )}
          <div className="work-week-graph-empty">{t.workWeek.noData}</div>
        </div>
      </div>
    )
  }

  return (
    <div className={overlayClass} data-week-start={displayWeekStartMs} data-clock-mode={clockMode} onClick={embedded ? undefined : onClose}>
      <div className="work-week-graph-window" onClick={(e) => e.stopPropagation()}>
        {!embedded && (
          <button type="button" className="work-week-graph-close" onClick={onClose} aria-label={t.workWeek.close}>×</button>
        )}
        {loadUnloadEvents.length > 0 && onResetLoadUnload && (
          <button type="button" className="work-week-graph-reset" onClick={onResetLoadUnload} title={t.workWeek.resetLoadUnloadTitle}>
            {t.workWeek.resetLoadUnload}
          </button>
        )}
        <div className={focusedDayUtc != null ? 'work-week-graph-header is-day-focus' : 'work-week-graph-header'}>
          <h2 className="work-week-graph-title">
            {(cardOverviewOpen
              ? t.workWeek.wholeCard
              : focusedDayUtc != null
                ? `${dayNames[clockParts(focusedDayUtc, clockMode).weekday] ?? ''} ${formatClockDate(focusedDayUtc, clockMode)}`
                : t.workWeek.weekGraphTitle) + (headingNote ? ` — ${headingNote}` : '')}
          </h2>
          <div className="work-week-graph-nav">
            {cardOverviewOpen ? (
              <button
                type="button"
                className="work-week-graph-nav-btn graph-nav-back"
                onClick={() => setCardOverviewOpen(false)}
              >
                {t.workWeek.backToWeek}
              </button>
            ) : focusedDayUtc != null ? (
              <>
                <button
                  type="button"
                  className="work-week-graph-nav-btn graph-nav-back"
                  onClick={() => setFocusedDayUtc(null)}
                >
                  {t.workWeek.backToWeek}
                </button>
                <button
                  type="button"
                  className="work-week-graph-nav-btn graph-nav-step"
                  disabled={dayBounds != null && focusedDayUtc <= dayBounds.first}
                  onClick={() => focusDay(addDays(focusedDayUtc, -1, clockMode))}
                  title={t.workWeek.previousDay}
                >
                  {t.workWeek.previousDay}
                </button>
                <GraphSwipeNav
                  className="graph-period-strip graph-period-strip--day"
                  onPrev={() => focusDay(addDays(focusedDayUtc, -1, clockMode))}
                  onNext={() => focusDay(addDays(focusedDayUtc, 1, clockMode))}
                  canPrev={dayBounds == null || focusedDayUtc > dayBounds.first}
                  canNext={dayBounds == null || focusedDayUtc < dayBounds.last}
                  label={t.workWeek.swipeDay}
                >
                  <span className="graph-period-edge" aria-hidden="true">‹</span>
                  <span className="work-week-graph-nav-calendar">
                    {`${dayNames[clockParts(focusedDayUtc, clockMode).weekday] ?? ''} ${formatClockDate(focusedDayUtc, clockMode)}`}
                  </span>
                  <span className="graph-period-edge" aria-hidden="true">›</span>
                </GraphSwipeNav>
                <button
                  type="button"
                  className="work-week-graph-nav-btn graph-nav-step"
                  disabled={dayBounds != null && focusedDayUtc >= dayBounds.last}
                  onClick={() => focusDay(addDays(focusedDayUtc, 1, clockMode))}
                  title={t.workWeek.nextDay}
                >
                  {t.workWeek.nextDay}
                </button>
                <p className="graph-period-caption">{t.workWeek.swipeDay}</p>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="work-week-graph-nav-btn graph-nav-step"
                  onClick={goPrevWeek}
                  title={t.workWeek.prevWeek}
                >
                  ‹
                </button>
                <GraphSwipeNav
                  className="graph-period-strip"
                  onPrev={goPrevWeek}
                  onNext={goNextWeek}
                  label={t.workWeek.swipeWeek}
                >
                  <span className="graph-period-edge" aria-hidden="true">‹</span>
                  <span className="work-week-graph-nav-calendar">
                    {formatWeekRange(displayWeekStartMs, clockMode)}
                  </span>
                  <span className="graph-period-edge" aria-hidden="true">›</span>
                </GraphSwipeNav>
                <button
                  type="button"
                  className="work-week-graph-nav-btn graph-nav-step"
                  onClick={goNextWeek}
                  title={t.workWeek.nextWeek}
                >
                  ›
                </button>
                <button
                  type="button"
                  className="work-week-graph-nav-btn work-week-graph-nav-today"
                  onClick={goToday}
                  title={t.workWeek.todayTitle}
                >
                  {t.workWeek.today}
                </button>
                <button
                  type="button"
                  className="work-week-graph-nav-btn"
                  onClick={() => {
                    setFocusedDayUtc(null)
                    setCardOverviewOpen(true)
                  }}
                >
                  {t.workWeek.wholeCard}
                </button>
                <p className="graph-period-caption">{t.workWeek.swipeWeek}</p>
              </>
            )}
            {focusedDayUtc != null ? (
              <span className="graph-clock-mode-info" role="status">
                {clockMode === 'utc' ? t.workWeek.shownInUtc : t.workWeek.shownInLocal}
              </span>
            ) : null}
            <TimeScaleSelect
              value={clockMode}
              onChange={onClockModeChange ?? (() => undefined)}
            />
            {!cardOverviewOpen && (
            <div className="graph-toolbar" role="toolbar" aria-label={t.workWeek.graphTools}>
              {!narrowViewport && (
              <button
                type="button"
                className={detailActive ? 'work-week-graph-nav-btn is-tool-active' : 'work-week-graph-nav-btn'}
                aria-pressed={detailActive}
                onClick={() => setDetailActive((on) => !on)}
                title={t.workWeek.showDetailTitle}
              >
                {t.workWeek.showDetail}
              </button>
              )}
              {showShiftToggle && (
              <label className="graph-shift-toggle">
                <input
                  type="checkbox"
                  checked={showShifts}
                  onChange={(event) => setShowShifts(event.target.checked)}
                />
                {t.workWeek.showShifts}
              </label>
              )}
            </div>
            )}
          </div>
          {focusedDayUtc == null && !cardOverviewOpen && (
            <WorkWeekGraphLegend t={t} distanceRecord={distanceRecord} clockMode={clockMode} showDailyDistance={showDailyDistance} />
          )}
        </div>

        {cardOverviewOpen ? (
          <CardCalendar
            days={days}
            clockMode={clockMode}
            dayNames={dayNames}
            currentWeekStartMs={displayWeekStartMs}
            onSelectWeek={(weekStart) => {
              showWeek(weekStart)
              setFocusedDayUtc(null)
              setCardOverviewOpen(false)
            }}
          />
        ) : focusedDayUtc != null ? (
          <section className="day-view-card">
            <WorkWeekGraphLegend t={t} distanceRecord={distanceRecord} clockMode={clockMode} showDailyDistance={showDailyDistance} />
            <GraphBlock
              key={focusedDayUtc}
              days={days}
              countryMarkers={countryMarkers}
              loadUnloadEvents={loadUnloadEvents}
              ferryTrainEvents={ferryTrainEvents}
              outModeEvents={outModeEvents ?? []}
              symbolMap={symbolMap}
              displayWeekStartMs={displayWeekStartMs}
              blockId="day-focus"
              dayNames={dayNames}
              clockMode={clockMode}
              detailActive={inspectActive}
              singleDayUtc={focusedDayUtc}
              zoomDomain={dayZoom}
              showFooter={false}
              workShifts={workShifts}
              showShifts={showShifts}
              onWindowChange={(windowMinutes, panMinute) => {
                dayWindowRef.current = { windowMinutes, panMinute }
              }}
            />
            <DayGraphRecordTables
              day={days.find((item) => item.dateUtc === focusedDayUtc)}
              rangeStartUtc={focusedDayUtc}
              rangeEndUtc={addDays(focusedDayUtc, 1, clockMode)}
              manualEntryBuffer={manualEntryBuffer}
              lastWithdrawalUtc={lastWithdrawalUtc}
              loadUnloadEvents={loadUnloadEvents}
              ferryTrainEvents={ferryTrainEvents}
              outModeEvents={outModeEvents ?? []}
              recordedGpsLocations={recordedGpsLocations ?? []}
              symbolMap={symbolMap}
              clockMode={clockMode}
            />
            <DayDrivingTable days={days} dayStartUtc={focusedDayUtc} dayEndUtc={addDays(focusedDayUtc, 1, clockMode)} clockMode={clockMode} />
            <WeeklyDrivingPanel days={days} dayEndUtc={addDays(focusedDayUtc, 1, clockMode)} />
            <FortnightDrivingRow days={days} dayEndUtc={addDays(focusedDayUtc, 1, clockMode)} />
          </section>
        ) : (
          <GraphSwipeNav
            className="graph-week-swipe"
            onPrev={goPrevWeek}
            onNext={goNextWeek}
            label={t.workWeek.swipeWeek}
          >
        <GraphBlock
          days={days}
          countryMarkers={countryMarkers}
          loadUnloadEvents={loadUnloadEvents}
          ferryTrainEvents={ferryTrainEvents}
          outModeEvents={outModeEvents ?? []}
          symbolMap={symbolMap}
          displayWeekStartMs={displayWeekStartMs}
          blockId="card1"
          title={card2Data != null ? t.workWeek.card1 : undefined}
          dayNames={dayNames}
          clockMode={clockMode}
          card={card}
          detailActive={inspectActive}
          onDayOpen={focusDay}
          workShifts={workShifts}
          showShifts={showShifts}
        />

        {showWeeklyRestPanel && (
          <WeeklyRestPanel days={days} weekStartUtc={displayWeekStartMs} clockMode={clockMode} />
        )}


        {card2Data != null && (
          <GraphBlock
            days={card2Data.days}
            countryMarkers={card2Data.countryMarkers}
            loadUnloadEvents={[]}
            ferryTrainEvents={[]}
            outModeEvents={[]}
            symbolMap={symbolMap}
            displayWeekStartMs={displayWeekStartMs}
            blockId="card2"
            title={t.workWeek.card2}
            dayNames={dayNames}
            clockMode={clockMode}
            detailActive={inspectActive}
            onDayOpen={focusDay}
          />
        )}
          </GraphSwipeNav>
        )}

        {faultsAndEvents.length > 0 && (
          <div className="work-week-graph-table-wrapper work-week-graph-warnings-wrapper">
            <div className="work-week-warnings-panel">
              <h3 className="work-week-warnings-title">{t.workWeek.warningsPanelTitle}</h3>
              <ul className="work-week-warnings-list">
              {faultsAndEvents.map((f) => (
                <li key={f.id} className="work-week-warnings-item">
                  <span className="work-week-warnings-time">{formatFaultTime(f.timestampUtc, clockMode)}</span>
                  <span className="work-week-warnings-label">
                    {(f.type === 'DRIVING_WITHOUT_CARD_WARNING' ? t.workWeek.faultDrivingWithoutCard : f.type === 'DRIVING_WITHOUT_VALID_CARD_WARNING' ? t.workWeek.faultDrivingWithoutValidCard : f.type === 'EXCESS_SPEED_WARNING' ? t.workWeek.faultExcessSpeed : null) ?? f.type}
                  </span>
                </li>
              ))}
              </ul>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
 