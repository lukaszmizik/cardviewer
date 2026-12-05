import type { DailyDrivingPeriod } from './dailyDrivingTime.ts'
import type { Activity, ActivityKind, Location, LocationRecordType, VehicleUse } from '../types/tacho.ts'

/**
 * Kontrola značek země na už určených směnách.
 * Nemění činnosti, odpočinky ani jejich délky. Počítá jen v UTC.
 * Odpočinek kratší než hranice denního řetězce sám směnu neuzavře:
 * modul nepřebírá jiné hranice než dodané pracovní úseky.
 */

const WORK_KINDS: readonly ActivityKind[] = ['driving', 'work', 'availability']

export type WorkPeriodMarkerIssue =
  | 'missing_start_country'
  | 'missing_end_country'
  | 'uncertain_start_country'
  | 'uncertain_end_country'
  | 'start_country_timing_uncertain'
  | 'end_country_timing_uncertain'
  | 'end_country_assignment_uncertain'

export type CardInsertion = {
  fromUtc: number
  toUtc: number
}

export type WorkPeriodMarkerEvidence = {
  locationIds: string[]
  /** GNSS, přechod hranice a další body, které značku země nenahrazují. */
  disregardedLocationIds: string[]
  activityIds: string[]
  cardInsertionUtc: number[]
}

export type WorkPeriodMarkerFinding = {
  issue: WorkPeriodMarkerIssue
  atUtc: number
  shiftStartUtc: number
  shiftEndUtc: number | null
  reason: string
  evidence: WorkPeriodMarkerEvidence
}

const ISSUE_ORDER: Record<WorkPeriodMarkerIssue, number> = {
  missing_start_country: 0,
  missing_end_country: 1,
  uncertain_start_country: 2,
  uncertain_end_country: 3,
  start_country_timing_uncertain: 4,
  end_country_timing_uncertain: 5,
  end_country_assignment_uncertain: 6,
}

/**
 * Pro každou spolehlivě uzavřenou směnu ověří značku začátku a konce.
 * Další START ani další vložení karty v téže směně novou směnu nezaloží.
 * Neúplná nebo nejednoznačná hranice vrací nejistotu, ne potvrzené chybění.
 */
export function assessDailyWorkPeriodMarkers(input: {
  periods: readonly DailyDrivingPeriod[]
  locations: readonly Location[]
  activities: readonly Activity[]
  cardInsertions?: readonly CardInsertion[]
  recordEndUtc?: number | null
  /** Použití vozidla. Samo o sobě značku nepřenáší, jen dokládá totožnost jízdy. */
  vehicleUses?: readonly VehicleUse[]
}): WorkPeriodMarkerFinding[] {
  const insertions = input.cardInsertions ?? []
  const vehicleUses = input.vehicleUses ?? []
  const findings: WorkPeriodMarkerFinding[] = []
  const seen = new Set<string>()
  const claimedStartIds = new Set<string>()
  const claimedEndIds = new Set<string>()
  const periods = [...input.periods].sort((left, right) => left.startUtc - right.startUtc)

  for (const period of periods) {
    const limit = period.endUtc ?? Number.POSITIVE_INFINITY
    const insertionUtc = unique(
      insertions
        .map((item) => item.fromUtc)
        .filter((utc) => utc >= period.startUtc && utc < limit),
    ).sort((a, b) => a - b)
    const shiftStartUtc = documentedShiftStart(period, input.activities, insertionUtc)
    if (shiftStartUtc == null) continue

    const shiftEndUtc = period.endUtc
    const evidence = evidenceFor(period, input.locations, input.activities, insertionUtc, shiftStartUtc, shiftEndUtc)
    const startKnown = startBoundaryKnown(period, input.recordEndUtc ?? null, shiftStartUtc)
    const endKnown = endBoundaryKnown(period, input.recordEndUtc ?? null)

    const startMarkers = placedMarkers(input.locations, 'start_country', shiftStartUtc, shiftEndUtc, 'start')
    const endMarkers = placedMarkers(input.locations, 'end_country', shiftStartUtc, shiftEndUtc, 'end')
    const unassignedEnd = shiftEndUtc == null ? [] : unassignedEndMarkers(input.locations, shiftEndUtc)
    const linkedStart =
      startKnown && startMarkers.onBoundary.length === 0
        ? linkedStartCountries(input.locations, vehicleUses, input.activities, shiftStartUtc, claimedStartIds)
        : []
    const linkedEnd =
      endKnown && shiftEndUtc != null && endMarkers.onBoundary.length === 0
        ? linkedEndCountries(input.locations, vehicleUses, input.activities, shiftEndUtc, claimedEndIds)
        : []
    for (const marker of startMarkers.onBoundary) claimedStartIds.add(marker.id)
    for (const marker of startMarkers.inside) claimedStartIds.add(marker.id)
    for (const marker of linkedStart) claimedStartIds.add(marker.id)
    for (const marker of endMarkers.onBoundary) claimedEndIds.add(marker.id)
    for (const marker of endMarkers.inside) claimedEndIds.add(marker.id)
    for (const marker of linkedEnd) claimedEndIds.add(marker.id)

    if (!startKnown) {
      pushOnce(findings, seen, {
        issue: 'uncertain_start_country',
        atUtc: shiftStartUtc,
        shiftStartUtc,
        shiftEndUtc,
        reason: 'Začátek směny není spolehlivě určen nebo záznam začátek nepokrývá.',
        evidence,
      })
    } else if (startMarkers.onBoundary.length === 0 && linkedStart.length === 0 && startMarkers.inside.length > 0) {
      pushOnce(findings, seen, {
        issue: 'start_country_timing_uncertain',
        atUtc: startMarkers.inside[0]!.recordedAtUtc,
        shiftStartUtc,
        shiftEndUtc,
        reason: 'Značka výchozí země ve směně je, ale není na začátku pracovní doby. Není to prokázané porušení.',
        evidence,
      })
    } else if (startMarkers.onBoundary.length === 0 && linkedStart.length === 0) {
      pushOnce(findings, seen, {
        issue: 'missing_start_country',
        atUtc: shiftStartUtc,
        shiftStartUtc,
        shiftEndUtc,
        reason: 'Ve směně chybí značka výchozí země.',
        evidence,
      })
    }

    if (!endKnown) {
      pushOnce(findings, seen, {
        issue: 'uncertain_end_country',
        atUtc: shiftEndUtc ?? input.recordEndUtc ?? shiftStartUtc,
        shiftStartUtc,
        shiftEndUtc,
        reason: 'Konec směny není spolehlivě určen, směna je otevřená, nebo záznam konec nepokrývá.',
        evidence,
      })
    } else if (endMarkers.onBoundary.length === 0 && linkedEnd.length === 0 && endMarkers.inside.length > 0) {
      pushOnce(findings, seen, {
        issue: 'end_country_timing_uncertain',
        atUtc: endMarkers.inside[0]!.recordedAtUtc,
        shiftStartUtc,
        shiftEndUtc,
        reason: 'Značka cílové země ve směně je, ale není na konci pracovní doby. Není to prokázané porušení.',
        evidence,
      })
    } else if (endMarkers.onBoundary.length === 0 && linkedEnd.length === 0 && unassignedEnd.length > 0) {
      pushOnce(findings, seen, {
        issue: 'end_country_assignment_uncertain',
        atUtc: unassignedEnd[0]!.recordedAtUtc,
        shiftStartUtc,
        shiftEndUtc,
        reason: 'Značka cílové země a konec použitý kontrolou nemají stejný čas v UTC včetně sekund. Přiřazení není spolehlivě doložené a není to prokázané porušení.',
        evidence: {
          ...evidence,
          locationIds: unique([...evidence.locationIds, ...unassignedEnd.map((location) => location.id)]),
        },
      })
    } else if (endMarkers.onBoundary.length === 0 && linkedEnd.length === 0) {
      pushOnce(findings, seen, {
        issue: 'missing_end_country',
        atUtc: shiftEndUtc!,
        shiftStartUtc,
        shiftEndUtc,
        reason: 'Ve směně chybí značka cílové země.',
        evidence,
      })
    }
  }

  return findings.sort(
    (a, b) => a.shiftStartUtc - b.shiftStartUtc || ISSUE_ORDER[a.issue] - ISSUE_ORDER[b.issue],
  )
}

function documentedShiftStart(
  period: DailyDrivingPeriod,
  activities: readonly Activity[],
  insertionUtc: readonly number[],
): number | null {
  const limit = period.endUtc ?? Number.POSITIVE_INFINITY
  let earliestWork: number | null = null
  for (const activity of activities) {
    if (!WORK_KINDS.includes(activity.kind)) continue
    if (activity.endUtc <= period.startUtc || activity.startUtc >= limit) continue
    const at = Math.max(activity.startUtc, period.startUtc)
    if (earliestWork == null || at < earliestWork) earliestWork = at
  }
  const earliestInsertion = insertionUtc.find((utc) => utc >= period.startUtc && utc < limit) ?? null
  if (earliestWork == null) return earliestInsertion
  if (earliestInsertion != null && earliestInsertion < earliestWork) return earliestInsertion
  return earliestWork
}

function startBoundaryKnown(
  period: DailyDrivingPeriod,
  recordEndUtc: number | null,
  shiftStartUtc: number,
): boolean {
  if (recordEndUtc != null && recordEndUtc < shiftStartUtc) return false
  if (period.result === 'insufficient_data') return false
  return (
    !period.uncertainties.includes('opening_rest_unmatched') &&
    !period.uncertainties.includes('unestablished_rest') &&
    !period.uncertainties.includes('unknown_interval')
  )
}

function endBoundaryKnown(period: DailyDrivingPeriod, recordEndUtc: number | null): boolean {
  if (period.endUtc == null || !period.closed) return false
  if (recordEndUtc != null && recordEndUtc < period.endUtc) return false
  if (period.result === 'ambiguous_boundaries' || period.result === 'insufficient_data') return false
  return (
    !period.uncertainties.includes('closing_rest_missing') &&
    !period.uncertainties.includes('multiple_rest_boundaries') &&
    !period.uncertainties.includes('unestablished_rest') &&
    !period.uncertainties.includes('unknown_interval')
  )
}

/**
 * Činnosti končí na celé minutě. Značka později v téže minutě UTC není stejný okamžik
 * a není důkaz, že cílová země chybí. Jiná minuta ani jiný den se k hranici nepárují.
 */
/**
 * Výchozí země před začátkem směny patří k následující směně jen tehdy,
 * když stejné použití vozidla začíná přesně v čase značky, v začátku směny ještě trvá
 * a činnosti od značky k začátku směny na sebe navazují. Časy činností se nemění.
 * Značka už použitá u dřívější směny se znovu nepřiřadí.
 */
/**
 * Cílová země po konci směny patří ke končící směně jen tehdy,
 * když stejné použití vozidla končí přesně v čase značky, v konci směny ještě trvá
 * a od konce směny ke značce pokračuje souvislý odpočinek.
 * Začátek odpočinku ani čas značky se nemění. Značka už použitá u dřívější směny se znovu nepřiřadí.
 */
function linkedEndCountries(
  locations: readonly Location[],
  vehicleUses: readonly VehicleUse[],
  activities: readonly Activity[],
  shiftEndUtc: number,
  claimed: ReadonlySet<string>,
): Location[] {
  return locations
    .filter((location) => location.recordType === 'end_country')
    .filter((location) => !claimed.has(location.id))
    .filter((location) => location.recordedAtUtc > shiftEndUtc)
    .filter((location) =>
      vehicleUses.some(
        (use) => use.toUtc === location.recordedAtUtc && use.fromUtc < shiftEndUtc && use.toUtc > shiftEndUtc,
      ),
    )
    .filter((location) => restContinues(activities, shiftEndUtc, location.recordedAtUtc))
}

function linkedStartCountries(
  locations: readonly Location[],
  vehicleUses: readonly VehicleUse[],
  activities: readonly Activity[],
  shiftStartUtc: number,
  claimed: ReadonlySet<string>,
): Location[] {
  return locations
    .filter((location) => location.recordType === 'start_country')
    .filter((location) => !claimed.has(location.id))
    .filter((location) => location.recordedAtUtc < shiftStartUtc)
    .filter((location) =>
      vehicleUses.some((use) => use.fromUtc === location.recordedAtUtc && use.toUtc > shiftStartUtc),
    )
    .filter((location) => activitiesContinue(activities, location.recordedAtUtc, shiftStartUtc))
}

function restContinues(activities: readonly Activity[], fromUtc: number, toUtc: number): boolean {
  if (!activitiesContinue(activities, fromUtc, toUtc)) return false
  const covering = activities.filter((activity) => activity.endUtc > fromUtc && activity.startUtc < toUtc)
  return covering.length > 0 && covering.every((activity) => activity.kind === 'rest')
}

function activitiesContinue(activities: readonly Activity[], fromUtc: number, toUtc: number): boolean {
  if (toUtc < fromUtc) return false
  if (toUtc === fromUtc) return true
  const covering = activities
    .filter((activity) => activity.endUtc > fromUtc && activity.startUtc < toUtc)
    .sort((left, right) => left.startUtc - right.startUtc || left.endUtc - right.endUtc)
  let cursor = fromUtc
  for (const activity of covering) {
    if (activity.startUtc > cursor) return false
    if (activity.endUtc > cursor) cursor = activity.endUtc
    if (cursor >= toUtc) return true
  }
  return cursor >= toUtc
}

function unassignedEndMarkers(locations: readonly Location[], shiftEndUtc: number): Location[] {
  if (shiftEndUtc % 60_000 !== 0) return []
  return locations
    .filter((location) => location.recordType === 'end_country')
    .filter((location) => location.recordedAtUtc > shiftEndUtc && location.recordedAtUtc < shiftEndUtc + 60_000)
    .sort((left, right) => left.recordedAtUtc - right.recordedAtUtc)
}

function placedMarkers(
  locations: readonly Location[],
  recordType: 'start_country' | 'end_country',
  shiftStartUtc: number,
  shiftEndUtc: number | null,
  edge: 'start' | 'end',
): { onBoundary: Location[]; inside: Location[] } {
  const onBoundary: Location[] = []
  const inside: Location[] = []
  for (const location of locations) {
    if (location.recordType !== recordType) continue
    const at = location.recordedAtUtc
    if (edge === 'start') {
      if (at === shiftStartUtc) onBoundary.push(location)
      else if (at > shiftStartUtc && (shiftEndUtc == null || at < shiftEndUtc)) inside.push(location)
      continue
    }
    if (shiftEndUtc == null) continue
    if (at === shiftEndUtc) onBoundary.push(location)
    else if (at > shiftStartUtc && at < shiftEndUtc) inside.push(location)
  }
  inside.sort((a, b) => a.recordedAtUtc - b.recordedAtUtc)
  return { onBoundary, inside }
}

function evidenceFor(
  period: DailyDrivingPeriod,
  locations: readonly Location[],
  activities: readonly Activity[],
  insertionUtc: readonly number[],
  shiftStartUtc: number,
  shiftEndUtc: number | null,
): WorkPeriodMarkerEvidence {
  const end = shiftEndUtc ?? Number.POSITIVE_INFINITY
  const inShift = (at: number) => at >= shiftStartUtc && at <= end
  const countryIds: string[] = []
  const disregarded: string[] = []
  for (const location of locations) {
    if (!inShift(location.recordedAtUtc)) continue
    if (location.recordType === 'start_country' || location.recordType === 'end_country') {
      countryIds.push(location.id)
    } else if (isDisregarded(location.recordType)) {
      disregarded.push(location.id)
    }
  }
  const activityIds = unique([
    ...period.drivingSourceActivityIds,
    ...activities
      .filter((activity) => WORK_KINDS.includes(activity.kind) && activity.endUtc > shiftStartUtc && activity.startUtc < end)
      .map((activity) => activity.id),
  ])
  return {
    locationIds: countryIds,
    disregardedLocationIds: disregarded,
    activityIds,
    cardInsertionUtc: [...insertionUtc],
  }
}

function isDisregarded(recordType: LocationRecordType | undefined): boolean {
  return (
    recordType === 'gps' ||
    recordType === 'border_crossing' ||
    recordType === 'load' ||
    recordType === 'unload' ||
    recordType === 'load_unload'
  )
}

function pushOnce(
  findings: WorkPeriodMarkerFinding[],
  seen: Set<string>,
  finding: WorkPeriodMarkerFinding,
): void {
  const key = `${finding.shiftStartUtc}:${finding.shiftEndUtc ?? 'open'}:${finding.issue}`
  if (seen.has(key)) return
  seen.add(key)
  findings.push(finding)
}

function unique<T>(values: readonly T[]): T[] {
  const result: T[] = []
  for (const value of values) {
    if (!result.includes(value)) result.push(value)
  }
  return result
}
