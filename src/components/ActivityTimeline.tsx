import { Fragment, useEffect, useLayoutEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react'
import { ACTIVITY_SYMBOL } from '../lib/activityPresentation'
import {
  activityBarHeight,
  activityGlyphColor,
  clockMinute,
  clusterShortSegments,
  formatWindowLabel,
  groupAxisEvents,
  isCountryMark,
  layoutMarks,
  markText,
  clampDayPan,
  mergeCrewIntervals,
  modeLanes,
  PAN_INERTIA_MIN_VELOCITY,
  panAfterScale,
  panFromPointer,
  PAN_SAMPLE_WINDOW_MS,
  restTitleKey,
  stepPanInertia,
  velocityFromPanSamples,
  type PanSample,
  rowChrome,
  scaleToWindow,
  SHIFT_LANE_HEIGHT,
  spanPercent,
  windowToScale,
  type AxisEvent,
  type ModeKind,
} from '../lib/activityChartLayout'
import { addDays, clockParts, formatClockDateTime, type ClockMode } from '../lib/clock'
import { FULL_DAY_MINUTES, formatMinuteClock, type ZoomDomain } from '../lib/graphGeometry'
import { sliceOutRangeForDay, type OutModeGraphModel, type OutModeGraphRange } from '../lib/outModeGraph'
import { TACHO_SYMBOLS, type FerryTrainEvent, type SymbolMap, type VehicleLoadUnloadEvent } from '../TachoTypes'
import { fill, formatDuration, useLanguage } from '../translations'
import type { CountryMarker, DayData, ParsedActivity } from '../workWeekTxtParser'

const DRAG_THRESHOLD_PX = 4
const FERRY_SYMBOL_ID = 49

type TrackDrag = {
  pointerId: number
  originX: number
  originY: number
  panStart: number
  windowMinutes: number
  width: number
  moved: boolean
}

type TrackGesture = {
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void
  onPointerUp: (event: ReactPointerEvent<HTMLDivElement>) => void
  onPointerCancel: (event: ReactPointerEvent<HTMLDivElement>) => void
  onPointerLeave: (event: ReactPointerEvent<HTMLDivElement>) => void
  onLostPointerCapture: (event: ReactPointerEvent<HTMLDivElement>) => void
  onClickCapture: (event: ReactMouseEvent<HTMLDivElement>) => void
}
const LOAD_SYMBOL_ID: Record<VehicleLoadUnloadEvent['type'], number> = {
  load: 52,
  unload: 53,
  both: 54,
}

type ShiftSpan = {
  index: number
  startUtc: number
  endUtc: number
}

type ActivityTimelineProps = {
  days: DayData[]
  clockMode: ClockMode
  dayNames: string[]
  zoom: ZoomDomain
  countryMarkers: CountryMarker[]
  loadUnloadEvents: VehicleLoadUnloadEvent[]
  ferryTrainEvents: FerryTrainEvent[]
  outModel: OutModeGraphModel
  workShifts: readonly ShiftSpan[]
  showShifts: boolean
  symbolMap?: SymbolMap | null
  daily: boolean
  onDayOpen?: (dateUtc: number) => void
  detailActive: boolean
  onWindowChange?: (windowMinutes: number, panMinute: number) => void
}

type DetailItem = {
  glyph?: string
  glyphColor?: string
  swatch?: string
  title: string
  lines: string[]
}

type DetailState = {
  title: string
  items: DetailItem[]
}

type HoverState = {
  x: number
  y: number
  item: DetailItem
}

function symbolChar(symbolMap: SymbolMap | null | undefined, id: number): string {
  return symbolMap?.[id] || TACHO_SYMBOLS[id] || ''
}

function markerMs(marker: CountryMarker, mode: ClockMode): number {
  if (marker.recordedAtUtc != null) return marker.recordedAtUtc
  const [hours, minutes] = marker.timeStr.split(':').map(Number)
  const [day, month, year] = marker.dateStr.split('.').map(Number)
  if (mode === 'utc') return Date.UTC(year, month - 1, day, hours ?? 0, minutes ?? 0)
  return new Date(year, month - 1, day, hours ?? 0, minutes ?? 0).getTime()
}

export function ActivityTimeline({
  days,
  clockMode,
  dayNames,
  zoom,
  countryMarkers,
  loadUnloadEvents,
  ferryTrainEvents,
  outModel,
  workShifts,
  showShifts,
  symbolMap,
  daily,
  onDayOpen,
  detailActive,
  onWindowChange,
}: ActivityTimelineProps) {
  const { t } = useLanguage()
  const boardRef = useRef<HTMLElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const measureRef = useRef<CanvasRenderingContext2D | null>(null)
  const [trackWidth, setTrackWidth] = useState(0)
  const [detail, setDetail] = useState<DetailState | null>(null)
  const [hover, setHover] = useState<HoverState | null>(null)

  useLayoutEffect(() => {
    const track = boardRef.current?.querySelector('.act-track')
    if (!(track instanceof HTMLElement)) return
    const update = () => setTrackWidth(track.clientWidth)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(track)
    return () => observer.disconnect()
  }, [days.length, daily])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    if (detail && !dialog.open) dialog.showModal()
    if (!detail && dialog.open) dialog.close()
  }, [detail])

  const seededWindow = Math.max(1, zoom.endMinute - zoom.startMinute)
  const [panMinute, setPanMinute] = useState(zoom.startMinute)
  const [windowMinutes, setWindowMinutes] = useState(seededWindow)
  const [grabbing, setGrabbing] = useState(false)
  const panRef = useRef(zoom.startMinute)
  const windowRef = useRef(seededWindow)
  const dragRef = useRef<TrackDrag | null>(null)
  const samplesRef = useRef<PanSample[]>([])
  const coastingRef = useRef(false)
  const inertiaRafRef = useRef(0)
  const suppressClickRef = useRef(false)
  const releaseRef = useRef<((event: PointerEvent) => void) | null>(null)
  const width = trackWidth > 0 ? trackWidth : 640
  const viewZoom: ZoomDomain = daily
    ? { startMinute: panMinute, endMinute: panMinute + windowMinutes }
    : zoom

  function publishWindow(nextWindow: number, nextPan: number) {
    windowRef.current = nextWindow
    panRef.current = nextPan
    onWindowChange?.(nextWindow, nextPan)
  }

  function stopInertia() {
    coastingRef.current = false
    if (inertiaRafRef.current) {
      cancelAnimationFrame(inertiaRafRef.current)
      inertiaRafRef.current = 0
    }
  }

  function applyPan(nextPan: number) {
    const pan = clampDayPan(nextPan, windowRef.current)
    publishWindow(windowRef.current, pan)
    setPanMinute(pan)
  }

  function changeWindow(nextWindow: number) {
    stopInertia()
    const nextPan = panAfterScale(panRef.current, windowRef.current, nextWindow)
    publishWindow(nextWindow, nextPan)
    setWindowMinutes(nextWindow)
    setPanMinute(nextPan)
  }

  function changePan(nextPan: number) {
    stopInertia()
    applyPan(nextPan)
  }

  function rememberPan(pan: number) {
    const now = performance.now()
    const samples = samplesRef.current
    samples.push({ t: now, pan })
    const cutoff = now - PAN_SAMPLE_WINDOW_MS
    samplesRef.current = samples.filter((sample) => sample.t >= cutoff)
  }

  function startInertia(velocity: number) {
    stopInertia()
    coastingRef.current = true
    let velocityNow = velocity
    let position = panRef.current
    let last = performance.now()
    const frame = (now: number) => {
      if (!coastingRef.current) {
        inertiaRafRef.current = 0
        return
      }
      const step = stepPanInertia(position, velocityNow, now - last, windowRef.current)
      last = now
      velocityNow = step.velocity
      position = step.position
      applyPan(position)
      if (step.stopped) {
        coastingRef.current = false
        inertiaRafRef.current = 0
        return
      }
      inertiaRafRef.current = requestAnimationFrame(frame)
    }
    inertiaRafRef.current = requestAnimationFrame(frame)
  }

  function disarmRelease() {
    const stop = releaseRef.current
    if (!stop) return
    releaseRef.current = null
    window.removeEventListener('pointerup', stop)
    window.removeEventListener('pointercancel', stop)
  }

  function armRelease(pointerId: number) {
    disarmRelease()
    const stop = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) return
      releaseDrag(pointerId, event.type !== 'pointercancel')
    }
    releaseRef.current = stop
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
  }

  useEffect(() => () => {
    coastingRef.current = false
    if (inertiaRafRef.current) cancelAnimationFrame(inertiaRafRef.current)
    const stop = releaseRef.current
    if (!stop) return
    window.removeEventListener('pointerup', stop)
    window.removeEventListener('pointercancel', stop)
  }, [])

  function releaseDrag(pointerId: number, coast: boolean, target?: HTMLElement) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== pointerId) return
    dragRef.current = null
    disarmRelease()
    if (drag.moved) {
      suppressClickRef.current = true
      setGrabbing(false)
    }
    if (target?.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId)
    if (coast && drag.moved) {
      rememberPan(panRef.current)
      const velocity = velocityFromPanSamples(samplesRef.current)
      samplesRef.current = []
      if (Math.abs(velocity) >= PAN_INERTIA_MIN_VELOCITY) startInertia(velocity)
      return
    }
    samplesRef.current = []
  }

  function endDrag(event: ReactPointerEvent<HTMLDivElement>) {
    releaseDrag(event.pointerId, event.type !== 'pointercancel', event.currentTarget)
  }

  function onTrackPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return
    stopInertia()
    samplesRef.current = []
    if (FULL_DAY_MINUTES - windowRef.current <= 0) return
    suppressClickRef.current = false
    dragRef.current = {
      pointerId: event.pointerId,
      originX: event.clientX,
      originY: event.clientY,
      panStart: panRef.current,
      windowMinutes: windowRef.current,
      width: event.currentTarget.clientWidth,
      moved: false,
    }
  }

  function onTrackPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || event.pointerId !== drag.pointerId) return
    if (!drag.moved) {
      const dx = event.clientX - drag.originX
      const dy = event.clientY - drag.originY
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return
      if (event.pointerType === 'touch' && Math.abs(dy) > Math.abs(dx)) {
        dragRef.current = null
        return
      }
      drag.moved = true
      suppressClickRef.current = true
      setGrabbing(true)
      samplesRef.current = [{ t: performance.now(), pan: drag.panStart }]
      armRelease(event.pointerId)
      try {
        event.currentTarget.setPointerCapture(event.pointerId)
      } catch {
        // Ukazatel už není aktivní. Tah ukončí pointerup nebo pointercancel.
      }
    }
    if (drag.moved) event.preventDefault()
    applyPan(panFromPointer(drag.panStart, event.clientX - drag.originX, drag.width, drag.windowMinutes))
    rememberPan(panRef.current)
  }

  function onTrackPointerLeave(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId || drag.moved) return
    dragRef.current = null
  }

  function onTrackClickCapture(event: ReactMouseEvent<HTMLDivElement>) {
    if (!suppressClickRef.current) return
    suppressClickRef.current = false
    event.preventDefault()
    event.stopPropagation()
  }

  const trackGesture: TrackGesture | undefined = daily
    ? {
        onPointerDown: onTrackPointerDown,
        onPointerMove: onTrackPointerMove,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
        onPointerLeave: onTrackPointerLeave,
        onLostPointerCapture: (event) => releaseDrag(event.pointerId, false, event.currentTarget),
        onClickCapture: onTrackClickCapture,
      }
    : undefined

  function stamp(ms: number): string {
    const text = formatClockDateTime(ms, clockMode)
    return clockMode === 'utc' ? `${text} UTC` : text
  }

  function durationLine(startMs: number, endMs: number): string {
    return formatDuration(Math.max(0, endMs - startMs), t.workWeek.hourUnit, t.workWeek.minuteUnit)
  }

  function measureEvents(events: readonly AxisEvent[]): { text: string; width: number } {
    const text = markText(events)
    const glyph = events.length === 1 && events[0]?.glyph === true
    if (measureRef.current == null && typeof document !== 'undefined') {
      measureRef.current = document.createElement('canvas').getContext('2d')
    }
    const context = measureRef.current
    if (!context) return { text, width: Math.ceil(text.length * 7.2) + 12 }
    context.font = glyph ? '18px SymbolTacho1, sans-serif' : '600 12px system-ui, sans-serif'
    return { text, width: Math.ceil(context.measureText(text).width) + (glyph ? 16 : 12) }
  }

  function activityDetail(activity: ParsedActivity): DetailItem {
    const key = restTitleKey(activity)
    const lines = [
      `${stamp(activity.startMs)} – ${stamp(activity.endMs)}`,
      durationLine(activity.startMs, activity.endMs),
    ]
    if (activity.isManualEntry) lines.push(t.workWeek.manualRecord)
    if (activity.slot === 2) lines.push(fill(t.workWeek.slotMarker, { slot: 2 }).replace(/^\s*\|\s*/, ''))
    if (activity.registration) lines.push(fill(t.workWeek.registrationMark, { plate: activity.registration }).replace(/^\s*\|\s*/, ''))
    return {
      glyph: key === 'neznámá' ? undefined : ACTIVITY_SYMBOL[key],
      glyphColor: activityGlyphColor(key),
      swatch: key === 'neznámá' ? '#d5dee6' : undefined,
      title: t.workWeek.activityTypes[key] ?? activity.type,
      lines,
    }
  }

  function openDetail(next: DetailState) {
    setHover(null)
    setDetail(next)
  }

  function showHover(event: ReactPointerEvent<HTMLElement>, item: DetailItem) {
    if (!detailActive || dragRef.current?.moved) return
    const board = boardRef.current
    if (!board) return
    const box = board.getBoundingClientRect()
    setHover({ x: event.clientX - box.left + 12, y: event.clientY - box.top + 16, item })
  }

  const ticks = [0, 1, 2, 3, 4].map((step) => {
    const minute = viewZoom.startMinute + (step * (viewZoom.endMinute - viewZoom.startMinute)) / 4
    return { left: step * 25, label: formatMinuteClock(minute) }
  })

  return (
    <div className={daily ? 'act-chart is-daily' : 'act-chart'}>
      <section ref={boardRef} className={daily ? 'act-board is-daily' : 'act-board'}>
        <div className="act-axis">
          <b className="act-axis-label">{clockMode === 'utc' ? 'UTC' : t.workWeek.localTime}</b>
          <div className="act-ticks">
            {ticks.map((tick) => (
              <span key={tick.left} style={{ left: `${tick.left}%` }}>{tick.label}</span>
            ))}
          </div>
        </div>
        {days.map((day) => (
          <DayTrack
            key={day.dateUtc}
            day={day}
            dayNames={dayNames}
            clockMode={clockMode}
            zoom={viewZoom}
            width={width}
            daily={daily}
            trackGesture={trackGesture}
            grabbing={grabbing}
            showShifts={showShifts}
            workShifts={workShifts}
            countryMarkers={countryMarkers}
            loadUnloadEvents={loadUnloadEvents}
            ferryTrainEvents={ferryTrainEvents}
            outModel={outModel}
            symbolMap={symbolMap}
            onDayOpen={onDayOpen}
            measureEvents={measureEvents}
            activityDetail={activityDetail}
            stamp={stamp}
            durationLine={durationLine}
            crewBand={t.workWeek.crewBand}
            outLabel="OUT"
            openDetail={openDetail}
            showHover={showHover}
            clearHover={() => setHover(null)}
            activityTitle={(count) => (count === 1 ? t.workWeek.activityDetail : t.workWeek.shortActivities)}
            shiftTitle={(index) => fill(t.workWeek.shiftName, { index })}
            minuteUnit={t.workWeek.minuteUnit}
            labels={{
              start: t.workWeek.activityLabels.START_COUNTRY ?? 'výchozí země',
              end: t.workWeek.activityLabels.END_COUNTRY ?? 'cílová země',
              ferry: t.workWeek.ferryTrainSection,
              load: t.workWeek.loadNoun,
              unload: t.workWeek.unloadNoun,
              both: t.workWeek.loadAndUnload,
              out: t.workWeek.outMode,
              crew: t.workWeek.crewMode,
              missingEnd: t.workWeek.deactivationMissing,
            }}
          />
        ))}
      </section>
      {daily && (
        <div className="act-zoom">
          <label htmlFor="act-scale">{t.workWeek.chartScale}</label>
          <input
            id="act-scale"
            type="range"
            min={0}
            max={100}
            step={1}
            value={windowToScale(windowMinutes)}
            aria-valuetext={formatWindowLabel(windowMinutes, t.workWeek.hourUnit, t.workWeek.minuteUnit)}
            onPointerDown={() => stopInertia()}
            onChange={(event) => changeWindow(scaleToWindow(Number(event.target.value)))}
          />
          <output htmlFor="act-scale">{formatWindowLabel(windowMinutes, t.workWeek.hourUnit, t.workWeek.minuteUnit)}</output>
          <label htmlFor="act-pan">{t.workWeek.timeScrub}</label>
          <input
            id="act-pan"
            type="range"
            min={0}
            max={Math.max(0, FULL_DAY_MINUTES - windowMinutes)}
            step="any"
            value={panMinute}
            disabled={windowMinutes >= FULL_DAY_MINUTES}
            onPointerDown={() => stopInertia()}
            onChange={(event) => changePan(Number(event.target.value))}
          />
          <output htmlFor="act-pan">
            {formatMinuteClock(panMinute)}–{formatMinuteClock(panMinute + windowMinutes)}
          </output>
        </div>
      )}
      {hover && detailActive && (
        <div className="graph-inspect is-visible act-hover" style={{ transform: `translate(${hover.x}px, ${hover.y}px)` }}>
          <DetailGlyph item={hover.item} />
          <div className="graph-inspect-body">
            <span className="graph-inspect-type">{hover.item.title}</span>
            {hover.item.lines.map((line) => (
              <span key={line} className="graph-inspect-range">{line}</span>
            ))}
          </div>
        </div>
      )}
      <dialog
        ref={dialogRef}
        className="act-dialog"
        onClose={() => setDetail(null)}
        onClick={(event) => {
          if (event.target === dialogRef.current) setDetail(null)
        }}
      >
        {detail && (
          <>
            <h2>{detail.title}</h2>
            <ul>
              {detail.items.map((item, index) => (
                <li key={`${item.title}-${index}`}>
                  <DetailGlyph item={item} />
                  <b>{item.title}</b>
                  {item.lines.map((line) => (
                    <span key={line}>{line}</span>
                  ))}
                </li>
              ))}
            </ul>
            <button type="button" className="act-dialog-close" onClick={() => setDetail(null)}>
              {t.workWeek.close}
            </button>
          </>
        )}
      </dialog>
    </div>
  )
}

function DetailGlyph({ item }: { item: DetailItem }) {
  if (item.glyph) {
    return <span className="tacho-icon act-dialog-glyph" style={{ color: item.glyphColor }}>{item.glyph}</span>
  }
  if (item.swatch) return <i className="act-dialog-swatch" style={{ background: item.swatch }} />
  return null
}

type DayTrackProps = {
  day: DayData
  dayNames: string[]
  clockMode: ClockMode
  zoom: ZoomDomain
  width: number
  daily: boolean
  showShifts: boolean
  workShifts: readonly ShiftSpan[]
  countryMarkers: CountryMarker[]
  loadUnloadEvents: VehicleLoadUnloadEvent[]
  ferryTrainEvents: FerryTrainEvent[]
  outModel: OutModeGraphModel
  symbolMap?: SymbolMap | null
  onDayOpen?: (dateUtc: number) => void
  measureEvents: (events: readonly AxisEvent[]) => { text: string; width: number }
  activityDetail: (activity: ParsedActivity) => DetailItem
  stamp: (ms: number) => string
  durationLine: (startMs: number, endMs: number) => string
  crewBand: string
  outLabel: string
  openDetail: (detail: DetailState) => void
  showHover: (event: ReactPointerEvent<HTMLElement>, item: DetailItem) => void
  clearHover: () => void
  activityTitle: (count: number) => string
  shiftTitle: (index: number) => string
  minuteUnit: string
  trackGesture?: TrackGesture
  grabbing?: boolean
  labels: {
    start: string
    end: string
    ferry: string
    load: string
    unload: string
    both: string
    out: string
    crew: string
    missingEnd: string
  }
}

function DayTrack(props: DayTrackProps) {
  const {
    day,
    dayNames,
    clockMode,
    zoom,
    width,
    daily,
    showShifts,
    workShifts,
    onDayOpen,
  } = props
  const dayStart = day.dateUtc
  const dayEnd = addDays(dayStart, 1, clockMode)
  const dayName = dayNames[clockParts(dayStart, clockMode).weekday] ?? day.dayLabel

  const dayShifts = workShifts.filter((shift) => shift.endUtc > dayStart && shift.startUtc < dayEnd)
  const crews = mergeCrewIntervals(day.activities)
  const outSlices = props.outModel.ranges.flatMap((range) => {
    const slice = sliceOutRangeForDay(range, dayStart, clockMode)
    return slice ? [{ range, slice }] : []
  })
  const orphans = props.outModel.orphanEnds.filter((orphan) => orphan.endMs >= dayStart && orphan.endMs < dayEnd)
  const lanes = modeLanes(crews.length > 0, outSlices.length > 0 || orphans.length > 0)

  const activities = [...day.activities].sort((left, right) => left.startMs - right.startMs || (left.slot ?? 1) - (right.slot ?? 1))
  const placedActivities = activities.flatMap((activity) => {
    const startMinute = clockMinute(dayStart, activity.startMs, clockMode)
    const endMinute = clockMinute(dayStart, activity.endMs, clockMode)
    const span = spanPercent(startMinute, endMinute, zoom)
    if (!span) return []
    const startPx = (span.left / 100) * width
    const endPx = startPx + (span.width / 100) * width
    return [{ activity, span, startPx, endPx, startMinute, endMinute }]
  })
  const short = placedActivities.filter((item) => item.endPx - item.startPx < 24)
  const reserveShortLabels = daily || short.length > 0

  const events = axisEvents(props, dayStart, dayEnd)
  const visibleEvents = events.filter((event) => event.minute >= zoom.startMinute && event.minute < zoom.endMinute)
  const placedMarks = width > 0
    ? layoutMarks(groupAxisEvents(visibleEvents), (minute) => ((minute - zoom.startMinute) / (zoom.endMinute - zoom.startMinute)) * width, width, props.measureEvents)
    : []
  const markLanes = placedMarks.some((mark) => mark.lane === 1) ? 2 : 1
  const chrome = rowChrome({
    shiftLanes: dayShifts.length,
    markLanes,
    daily,
    modeLaneCount: lanes.length,
    reserveShortLabels,
  })
  const clusters = clusterShortSegments(short)

  return (
    <div className="act-row">
      <button
        type="button"
        className="act-date"
        disabled={onDayOpen == null}
        onClick={() => onDayOpen?.(dayStart)}
      >
        {dayName}
        <small>{day.dateStr}</small>
      </button>
      <div
        className={props.grabbing ? 'act-track is-grabbing' : 'act-track'}
        style={{ height: chrome.height }}
        onPointerDown={props.trackGesture?.onPointerDown}
        onPointerMove={props.trackGesture?.onPointerMove}
        onPointerUp={props.trackGesture?.onPointerUp}
        onPointerCancel={props.trackGesture?.onPointerCancel}
        onPointerLeave={props.trackGesture?.onPointerLeave}
        onLostPointerCapture={props.trackGesture?.onLostPointerCapture}
        onClickCapture={props.trackGesture?.onClickCapture}
      >
        {showShifts && dayShifts.map((shift, lane) => {
          const startMinute = clockMinute(dayStart, Math.max(shift.startUtc, dayStart), clockMode)
          const endMinute = clockMinute(dayStart, Math.min(shift.endUtc, dayEnd), clockMode)
          const span = spanPercent(startMinute, endMinute, zoom)
          if (!span) return null
          const startsInView = shift.startUtc >= dayStart && startMinute >= zoom.startMinute - 0.05
          const endsInView = shift.endUtc <= dayEnd && endMinute <= zoom.endMinute + 0.05
          const item: DetailItem = {
            title: props.shiftTitle(shift.index),
            lines: [props.stamp(shift.startUtc), props.stamp(shift.endUtc), props.durationLine(shift.startUtc, shift.endUtc)],
          }
          return (
            <button
              key={`shift-${shift.index}`}
              type="button"
              className={`act-shift${startsInView ? ' is-start' : ''}${endsInView ? ' is-end' : ' is-cont'}`}
              style={{ left: `${span.left}%`, width: `${span.width}%`, top: lane * SHIFT_LANE_HEIGHT }}
              aria-label={`${item.title}, ${item.lines[0]} – ${item.lines[1]}`}
              onClick={() => props.openDetail({ title: item.title, items: [item] })}
              onPointerEnter={(event) => props.showHover(event, item)}
              onPointerLeave={props.clearHover}
            >
              <span>{startsInView ? props.shiftTitle(shift.index) : `↳ ${shift.index}`}</span>
            </button>
          )
        })}
        {placedMarks.map((mark, index) => {
          const country = isCountryMark(mark.events)
          const glyph = mark.events.length === 1 && mark.events[0]?.glyph === true
          const item = markDetail(mark.events, props)
          const top = dayShifts.length * SHIFT_LANE_HEIGHT + mark.lane * 22
          return (
            <Fragment key={`mark-wrap-${mark.left}-${index}`}>
              {[...new Set(mark.events.map((event) => event.minute))].map((minute) => (
                <i
                  key={`pin-${minute}-${index}`}
                  className="act-pin"
                  style={{
                    left: ((minute - zoom.startMinute) / (zoom.endMinute - zoom.startMinute)) * width,
                    top: top + 10,
                    bottom: chrome.gutter + 3,
                  }}
                />
              ))}
              <button
                type="button"
                className={country ? 'act-mark is-country' : `act-mark${glyph ? ' is-glyph tacho-icon' : ''}`}
                style={{ left: mark.left, top, width: mark.width }}
                aria-label={item.lines.join(', ') || item.title}
                onClick={() => props.openDetail({ title: item.title, items: [item] })}
                onPointerEnter={(event) => props.showHover(event, item)}
                onPointerLeave={props.clearHover}
              >
                {mark.text}
              </button>
            </Fragment>
          )
        })}
        {placedActivities.map(({ activity, span }) => {
          const key = restTitleKey(activity)
          const item = props.activityDetail(activity)
          const pixelWidth = (span.width / 100) * width
          return (
            <button
              key={`${activity.startMs}-${activity.endMs}-${activity.slot ?? 1}-${activity.type}`}
              type="button"
              className={activity.isManualEntry ? 'act-bar is-manual' : 'act-bar'}
              data-activity-type={activity.type}
              data-slot={activity.slot ?? 1}
              data-manual={activity.isManualEntry ? '1' : '0'}
              style={{
                left: `${span.left}%`,
                width: `${span.width}%`,
                height: activityBarHeight(activity.type, daily),
                bottom: chrome.gutter,
                background: key === 'neznámá' ? '#d5dee6' : item.swatch ?? barBackground(activity),
                color: activityGlyphColor(key),
              }}
              aria-label={`${item.title}, ${item.lines[0] ?? ''}`}
              onClick={() => props.openDetail({ title: props.activityTitle(1), items: [item] })}
              onPointerEnter={(event) => props.showHover(event, item)}
              onPointerLeave={props.clearHover}
            >
              {pixelWidth >= 24 && key !== 'neznámá' && (
                <span className="tacho-icon act-glyph">{ACTIVITY_SYMBOL[key]}</span>
              )}
              {activity.slot === 2 && pixelWidth >= 36 && <em className="act-slot">2</em>}
              {activity.isManualEntry && pixelWidth >= 55 && <em className="act-manual-label">M</em>}
              {activity.isManualEntry && <i className="act-manual-mark" />}
            </button>
          )
        })}
        {lanes.map((kind) => kind === 'crew'
          ? crews.map((interval) => (
            <ModeBand
              key={`crew-${interval.startMs}`}
              kind="crew"
              startMs={interval.startMs}
              endMs={interval.endMs}
              dayStart={dayStart}
              clockMode={clockMode}
              zoom={zoom}
              width={width}
              bottom={chrome.labels + 16 * lanes.indexOf('crew')}
              label={props.crewBand}
              minLabel={48}
              detail={{
                title: props.labels.crew,
                lines: [props.stamp(interval.startMs), props.stamp(interval.endMs), props.durationLine(interval.startMs, interval.endMs)],
              }}
              openDetail={props.openDetail}
              showHover={props.showHover}
              clearHover={props.clearHover}
            />
          ))
          : outSlices.map(({ range, slice }) => (
            <ModeBand
              key={`out-${range.startMs}-${slice.startMs}`}
              kind="out"
              startMs={slice.startMs}
              endMs={slice.endMs}
              dayStart={dayStart}
              clockMode={clockMode}
              zoom={zoom}
              width={width}
              bottom={chrome.labels + 16 * lanes.indexOf('out')}
              label={props.outLabel}
              minLabel={24}
              detail={outDetail(range, props)}
              openDetail={props.openDetail}
              showHover={props.showHover}
              clearHover={props.clearHover}
            />
          )))}
        {orphans.map((orphan) => {
          const minute = clockMinute(dayStart, orphan.endMs, clockMode)
          const span = spanPercent(minute, minute + 1, zoom)
          if (!span || lanes.indexOf('out') < 0) return null
          const item: DetailItem = {
            title: props.labels.out,
            swatch: '#ed850e',
            lines: [props.stamp(orphan.endMs), props.labels.missingEnd],
          }
          return (
            <button
              key={`out-end-${orphan.endMs}`}
              type="button"
              className="act-mode is-out"
              style={{ left: `${span.left}%`, width: 3, bottom: chrome.labels + 16 * lanes.indexOf('out') }}
              aria-label={item.lines.join(', ')}
              onClick={() => props.openDetail({ title: item.title, items: [item] })}
            />
          )
        })}
        {clusters.map((cluster, index) => {
          const first = cluster[0]!
          const last = cluster[cluster.length - 1]!
          const center = Math.max(27, Math.min(width - 27, (first.startPx + last.endPx) / 2))
          const label = cluster.length === 1
            ? `${cluster[0]!.activity.durationMinutes} ${props.minuteUnit}`
            : `${cluster.length} ▸`
          const items = cluster.map((entry) => props.activityDetail(entry.activity))
          return (
            <span key={`short-${first.activity.startMs}-${index}`}>
              <i className="act-guide" style={{ left: center }} />
              <button
                type="button"
                className="act-tiny"
                style={{ left: center }}
                aria-label={props.activityTitle(cluster.length)}
                onClick={() => props.openDetail({ title: props.activityTitle(cluster.length), items })}
              >
                {label}
              </button>
            </span>
          )
        })}
      </div>
    </div>
  )
}

function barBackground(activity: ParsedActivity): string {
  const key = restTitleKey(activity)
  if (key === 'odpočinek>45h') return '#4486df'
  if (key === 'odpočinek>24h') return '#60a5fa'
  if (key === 'řízení') return '#bc2041'
  if (key === 'práce') return '#c6a12e'
  if (key === 'pohotovost') return '#ce7796'
  if (key === 'neznámá') return '#d5dee6'
  return '#34804e'
}

function axisEvents(props: DayTrackProps, dayStart: number, dayEnd: number): AxisEvent[] {
  const events: AxisEvent[] = []
  for (const marker of props.countryMarkers) {
    const ms = markerMs(marker, props.clockMode)
    if (ms < dayStart || ms >= dayEnd) continue
    events.push({
      minute: clockMinute(dayStart, ms, props.clockMode),
      ms,
      code: marker.countryCode || 'CZ',
      kind: marker.activityId === 'END_COUNTRY' ? 'end' : 'start',
    })
  }
  for (const ferry of props.ferryTrainEvents) {
    if (ferry.type !== 'activation' || ferry.minuteStartUtc < dayStart || ferry.minuteStartUtc >= dayEnd) continue
    const glyph = symbolChar(props.symbolMap, FERRY_SYMBOL_ID)
    events.push({
      minute: clockMinute(dayStart, ferry.minuteStartUtc, props.clockMode),
      ms: ferry.minuteStartUtc,
      code: '',
      kind: 'ferry',
      label: glyph || '⚓',
      glyph: glyph !== '',
    })
  }
  for (const load of props.loadUnloadEvents) {
    if (load.minuteStartUtc < dayStart || load.minuteStartUtc >= dayEnd) continue
    const glyph = symbolChar(props.symbolMap, LOAD_SYMBOL_ID[load.type])
    events.push({
      minute: clockMinute(dayStart, load.minuteStartUtc, props.clockMode),
      ms: load.minuteStartUtc,
      code: '',
      kind: load.type,
      label: glyph || markText([{ minute: 0, ms: 0, code: '', kind: load.type }]),
      glyph: glyph !== '',
    })
  }
  return events
}

function markDetail(events: readonly AxisEvent[], props: DayTrackProps): DetailItem {
  const names: Record<AxisEvent['kind'], string> = {
    start: props.labels.start,
    end: props.labels.end,
    ferry: props.labels.ferry,
    load: props.labels.load,
    unload: props.labels.unload,
    both: props.labels.both,
  }
  const lines = events.map((event) => `${names[event.kind]}${event.code ? ` ${event.code}` : ''} · ${props.stamp(event.ms)}`)
  return {
    title: events.length > 1 ? props.activityTitle(events.length) : names[events[0]!.kind],
    lines,
  }
}

function outDetail(range: OutModeGraphRange, props: DayTrackProps): DetailItem {
  const lines = [
    props.stamp(range.startMs),
    range.incomplete ? props.labels.missingEnd : props.stamp(range.endMs),
    props.durationLine(range.startMs, range.endMs),
  ]
  return { title: props.labels.out, swatch: '#ed850e', lines }
}

function ModeBand({
  kind,
  startMs,
  endMs,
  dayStart,
  clockMode,
  zoom,
  width,
  bottom,
  label,
  minLabel,
  detail,
  openDetail,
  showHover,
  clearHover,
}: {
  kind: ModeKind
  startMs: number
  endMs: number
  dayStart: number
  clockMode: ClockMode
  zoom: ZoomDomain
  width: number
  bottom: number
  label: string
  minLabel: number
  detail: DetailItem
  openDetail: (detail: DetailState) => void
  showHover: (event: ReactPointerEvent<HTMLElement>, item: DetailItem) => void
  clearHover: () => void
}) {
  const span = spanPercent(clockMinute(dayStart, startMs, clockMode), clockMinute(dayStart, endMs, clockMode), zoom)
  if (!span) return null
  const pixelWidth = (span.width / 100) * width
  return (
    <button
      type="button"
      className={kind === 'crew' ? 'act-mode is-crew' : 'act-mode is-out'}
      style={{ left: `${span.left}%`, width: `${span.width}%`, bottom }}
      aria-label={`${detail.title}, ${detail.lines[0] ?? ''}`}
      onClick={() => openDetail({ title: detail.title, items: [detail] })}
      onPointerEnter={(event) => showHover(event, detail)}
      onPointerLeave={clearHover}
    >
      {pixelWidth >= minLabel ? label : ''}
    </button>
  )
}
