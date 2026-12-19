import { easternDateParts } from '../../utils/eventDateLabel.js'

export const MS_PER_DAY = 24 * 60 * 60 * 1000

export interface WeekWindow {
  startIso: string
  endIso: string
  label: string
}

/**
 * The Eastern-calendar Monday-Sunday week containing `referenceDate` (weekOffset 0), or the one
 * right after it (weekOffset 1). Derives the weekday from the Eastern Y/M/D via a UTC-anchored
 * Date rather than a second Intl formatter — a calendar date's day-of-week doesn't depend on
 * time-of-day, so this is exact regardless of what time `referenceDate` actually falls at.
 */
export function weekWindow(weekOffset: 0 | 1, referenceDate = new Date()): WeekWindow {
  const { year, month, day } = easternDateParts(referenceDate)
  const asUtc = new Date(Date.UTC(year, month - 1, day))
  const daysSinceMonday = (asUtc.getUTCDay() + 6) % 7
  const monday = new Date(asUtc.getTime() - daysSinceMonday * MS_PER_DAY + weekOffset * 7 * MS_PER_DAY)
  const sunday = new Date(monday.getTime() + 6 * MS_PER_DAY)
  const toIso = (d: Date) => d.toISOString().slice(0, 10)
  const startIso = toIso(monday)
  const endIso = toIso(sunday)
  return { startIso, endIso, label: `${startIso} – ${endIso}` }
}

const easternHourFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: 'numeric',
  hour12: false
})

/**
 * Eastern hour-of-day, 0-23. Normalizes Intl's documented `hour12: false` quirk of formatting
 * midnight as "24" in some environments instead of "0".
 */
export function easternHour(date: Date): number {
  return Number(easternHourFormatter.format(date)) % 24
}

/** Eastern weekday as Date.getUTCDay()'s own convention: 0=Sunday .. 6=Saturday. */
export function easternWeekday(date: Date): number {
  const { year, month, day } = easternDateParts(date)
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}
