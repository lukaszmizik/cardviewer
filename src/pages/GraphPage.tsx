import { GraphView } from '../components/GraphView'
import type { ClockMode } from '../lib/clock'
import type { DriverCardData } from '../types/tacho'

type GraphPageProps = {
  data: DriverCardData | null
  onUploadCard: () => void
  focusedDayUtc?: number | null
  clockMode: ClockMode
  onClockModeChange: (mode: ClockMode) => void
}

export function GraphPage({ data, onUploadCard, focusedDayUtc = null, clockMode, onClockModeChange }: GraphPageProps) {
  return (
    <GraphView
      data={data}
      onUploadCard={onUploadCard}
      focusedDayUtc={focusedDayUtc}
      clockMode={clockMode}
      onClockModeChange={onClockModeChange}
    />
  )
}
