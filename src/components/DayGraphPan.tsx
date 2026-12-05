import { createContext, useContext, useEffect, useRef, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from 'react'
import { useLanguage } from '../translations'
import {
  chartPixelWidthFromSvgRect,
  DAY_DETAIL_CHART_WIDTH,
  DAY_DETAIL_LABEL_WIDTH,
  DAY_WINDOW_MINUTES,
  formatMinuteClock,
  maxDayPanStart,
} from '../lib/graphGeometry'

/** Živá poloha výřezu v minutách, včetně zlomků. Text hodiny se zaokrouhluje zvlášť. */
export type DayPanMotion = { minute: number }

const DayPanMotionContext = createContext<RefObject<DayPanMotion> | null>(null)

export function useDayPanMotion(): RefObject<DayPanMotion> | null {
  return useContext(DayPanMotionContext)
}

type DayGraphPanProps = {
  children: ReactNode
}

type DragState = {
  pointerId: number
  pointerX: number
  panStart: number
  chartPx: number
}

type PanSample = {
  t: number
  pan: number
}

const SAMPLE_WINDOW_MS = 90
const INERTIA_FRICTION = 0.0052
const INERTIA_MIN_VELOCITY = 0.012
const INERTIA_STOP_VELOCITY = 0.00035

function clampPan(value: number): number {
  return Math.max(0, Math.min(maxDayPanStart(), value))
}

function velocityFromSamples(samples: PanSample[]): number {
  if (samples.length < 2) return 0
  const newest = samples[samples.length - 1]!
  const cutoff = newest.t - SAMPLE_WINDOW_MS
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

export function DayGraphPan({ children }: DayGraphPanProps) {
  const { t } = useLanguage()
  const viewportRef = useRef<HTMLDivElement>(null)
  const rangeRef = useRef<HTMLInputElement>(null)
  const labelRef = useRef<HTMLSpanElement>(null)
  const dragRef = useRef<DragState | null>(null)
  const samplesRef = useRef<PanSample[]>([])
  const motionRef = useRef<DayPanMotion>({ minute: 0 })
  const layersRef = useRef<Element[] | null>(null)
  const pendingRef = useRef<number | null>(null)
  const paintRafRef = useRef(0)
  const inertiaRafRef = useRef(0)
  const coastingRef = useRef(false)

  function chartPixelWidth(): number {
    const viewport = viewportRef.current
    if (!viewport) return DAY_DETAIL_CHART_WIDTH
    const svg = viewport.querySelector('svg')
    if (!svg) return viewport.clientWidth
    const rect = svg.getBoundingClientRect()
    return chartPixelWidthFromSvgRect(rect.width, DAY_DETAIL_CHART_WIDTH, DAY_DETAIL_LABEL_WIDTH)
  }

  function chartUnits(viewport: HTMLElement): number {
    const svg = viewport.querySelector('svg')
    const parsed = Number(svg?.getAttribute('data-pan-chart-width'))
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DAY_DETAIL_CHART_WIDTH
  }

  function panLayers(viewport: HTMLElement): Element[] {
    const cached = layersRef.current
    if (cached && cached.length > 0 && cached[0]!.isConnected) return cached
    const layers = Array.from(viewport.querySelectorAll('[data-day-pan-layer]'))
    layersRef.current = layers
    return layers
  }

  function applyPan(minute: number) {
    const next = clampPan(minute)
    motionRef.current.minute = next
    const viewport = viewportRef.current
    if (viewport) {
      const dx = -(next / DAY_WINDOW_MINUTES) * chartUnits(viewport)
      const transform = `translate(${dx} 0)`
      for (const layer of panLayers(viewport)) layer.setAttribute('transform', transform)
    }
    const range = rangeRef.current
    const spoken = `${formatMinuteClock(next)} až ${formatMinuteClock(next + DAY_WINDOW_MINUTES)}`
    if (range) {
      const asText = String(next)
      if (range.value !== asText) range.value = asText
      if (range.getAttribute('aria-valuetext') !== spoken) range.setAttribute('aria-valuetext', spoken)
    }
    const label = labelRef.current
    const visible = `${formatMinuteClock(next)} – ${formatMinuteClock(next + DAY_WINDOW_MINUTES)}`
    if (label && label.textContent !== visible) label.textContent = visible
  }

  function stopPaint() {
    if (paintRafRef.current) {
      cancelAnimationFrame(paintRafRef.current)
      paintRafRef.current = 0
    }
    pendingRef.current = null
  }

  function stopInertia() {
    coastingRef.current = false
    if (inertiaRafRef.current) {
      cancelAnimationFrame(inertiaRafRef.current)
      inertiaRafRef.current = 0
    }
  }

  /** Poslední požadovaná poloha, nejvýš jedno vykreslení za snímek. */
  function queuePan(minute: number) {
    pendingRef.current = clampPan(minute)
    if (paintRafRef.current) return
    paintRafRef.current = requestAnimationFrame(() => {
      paintRafRef.current = 0
      const value = pendingRef.current
      pendingRef.current = null
      if (value == null) return
      applyPan(value)
    })
  }

  function flushPending() {
    if (!paintRafRef.current && pendingRef.current == null) return
    const value = pendingRef.current ?? motionRef.current.minute
    stopPaint()
    applyPan(value)
  }

  function startInertia(velocity: number) {
    stopInertia()
    stopPaint()
    coastingRef.current = true
    let v = velocity
    let pos = motionRef.current.minute
    let last = performance.now()

    const frame = (now: number) => {
      if (!coastingRef.current) {
        inertiaRafRef.current = 0
        return
      }
      const dt = Math.min(32, now - last)
      last = now
      v *= Math.exp(-INERTIA_FRICTION * dt)
      const unclamped = pos + v * dt
      const next = clampPan(unclamped)
      pos = next
      applyPan(next)
      if (next !== unclamped || Math.abs(v) < INERTIA_STOP_VELOCITY) {
        coastingRef.current = false
        inertiaRafRef.current = 0
        return
      }
      inertiaRafRef.current = requestAnimationFrame(frame)
    }

    inertiaRafRef.current = requestAnimationFrame(frame)
  }

  function endDrag(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = dragRef.current
    if (drag && event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    flushPending()
    const velocity = velocityFromSamples(samplesRef.current)
    dragRef.current = null
    samplesRef.current = []
    if (Math.abs(velocity) >= INERTIA_MIN_VELOCITY) startInertia(velocity)
  }

  function nudgePan(next: number) {
    stopInertia()
    queuePan(next)
  }

  useEffect(() => () => {
    stopInertia()
    stopPaint()
  }, [])

  const initialLabel = `${formatMinuteClock(0)} – ${formatMinuteClock(DAY_WINDOW_MINUTES)}`

  return (
    <DayPanMotionContext.Provider value={motionRef}>
      <div className="day-graph-pan">
        <div
          ref={viewportRef}
          className="day-graph-pan-viewport"
          onPointerDown={(event) => {
            if (event.button !== 0) return
            const target = event.target as HTMLElement
            if (target.closest('.graph-day-row-hit')) return
            stopInertia()
            flushPending()
            const now = performance.now()
            dragRef.current = {
              pointerId: event.pointerId,
              pointerX: event.clientX,
              panStart: motionRef.current.minute,
              chartPx: chartPixelWidth(),
            }
            samplesRef.current = [{ t: now, pan: motionRef.current.minute }]
            try {
              event.currentTarget.setPointerCapture(event.pointerId)
            } catch {
              // Prohlížeč odmítne zachycení, když ukazatel už není aktivní. Tah dál sledují události na ploše.
            }
            event.preventDefault()
          }}
          onPointerMove={(event) => {
            const drag = dragRef.current
            if (!drag || event.pointerId !== drag.pointerId) return
            const deltaMinutes = ((event.clientX - drag.pointerX) / drag.chartPx) * DAY_WINDOW_MINUTES
            const pan = clampPan(drag.panStart - deltaMinutes)
            const now = performance.now()
            samplesRef.current.push({ t: now, pan })
            samplesRef.current = samplesRef.current.filter((sample) => sample.t >= now - SAMPLE_WINDOW_MS)
            queuePan(pan)
          }}
          onPointerUp={endDrag}
          onPointerCancel={(event) => {
            if (event.currentTarget.hasPointerCapture(event.pointerId)) {
              event.currentTarget.releasePointerCapture(event.pointerId)
            }
            dragRef.current = null
            samplesRef.current = []
            flushPending()
            stopInertia()
          }}
        >
          {children}
        </div>
        <label className="day-graph-pan-scrubber">
          <span className="day-graph-pan-scrubber-label">{t.workWeek.timeScrub}</span>
          <input
            ref={rangeRef}
            type="range"
            className="day-graph-pan-range"
            min={0}
            max={maxDayPanStart()}
            step="any"
            defaultValue={0}
            aria-valuetext={`${formatMinuteClock(0)} až ${formatMinuteClock(DAY_WINDOW_MINUTES)}`}
            onPointerDown={() => {
              stopInertia()
            }}
            onChange={(event) => {
              stopInertia()
              queuePan(Number(event.target.value))
            }}
            onKeyDown={(event) => {
              const key = event.key
              if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'ArrowUp' && key !== 'ArrowDown' && key !== 'Home' && key !== 'End' && key !== 'PageUp' && key !== 'PageDown') {
                return
              }
              event.preventDefault()
              const current = pendingRef.current ?? motionRef.current.minute
              if (key === 'Home') nudgePan(0)
              else if (key === 'End') nudgePan(maxDayPanStart())
              else if (key === 'PageUp') nudgePan(current + 60)
              else if (key === 'PageDown') nudgePan(current - 60)
              else if (key === 'ArrowLeft' || key === 'ArrowDown') nudgePan(current - 1)
              else nudgePan(current + 1)
            }}
          />
          <span ref={labelRef} className="day-graph-pan-range-label">
            {initialLabel}
          </span>
        </label>
      </div>
    </DayPanMotionContext.Provider>
  )
}
