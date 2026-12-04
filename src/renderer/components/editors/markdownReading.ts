/** How a rendered Markdown file reads: its text size and its side margins. Kept per profile on this computer. */

export const READING_ZOOM_MIN = 0.6
export const READING_ZOOM_MAX = 2
export const READING_ZOOM_STEP = 0.1

export type ReadingMargin = 'small' | 'medium' | 'large'

export const READING_MARGINS: ReadonlyArray<{ value: ReadingMargin; label: string }> = [
  { value: 'small', label: 'Small' },
  { value: 'medium', label: 'Medium' },
  { value: 'large', label: 'Large' }
]

export const DEFAULT_READING_MARGIN: ReadingMargin = 'medium'

/** The space left and right of the text for each margin choice. */
export const READING_MARGIN_SIZE: Record<ReadingMargin, string> = {
  small: '12px',
  medium: '32px',
  large: '72px'
}

/** A zoom within the allowed range, on a whole tenth (no 1.0000001 from repeated adds). */
export function clampReadingZoom(value: number): number {
  if (!Number.isFinite(value)) return 1
  const clamped = Math.min(READING_ZOOM_MAX, Math.max(READING_ZOOM_MIN, value))
  return Math.round(clamped * 10) / 10
}

export function stepReadingZoom(zoom: number, direction: 1 | -1): number {
  return clampReadingZoom(zoom + direction * READING_ZOOM_STEP)
}

export function parseReadingZoom(stored: string | null): number {
  const value = stored === null || stored.trim() === '' ? Number.NaN : Number(stored)
  return Number.isFinite(value) ? clampReadingZoom(value) : 1
}

export function parseReadingMargin(stored: string | null): ReadingMargin {
  return READING_MARGINS.some((margin) => margin.value === stored) ? stored as ReadingMargin : DEFAULT_READING_MARGIN
}
