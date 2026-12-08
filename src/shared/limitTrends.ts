/** How the 5-hour and weekly limits moved over time, from the readings Mousse kept of them. */

export type LimitTrendRange = '24h' | '7d' | '30d'
export const LIMIT_TREND_RANGES: readonly LimitTrendRange[] = ['24h', '7d', '30d']
export type LimitTrendWindowId = 'five_hour' | 'seven_day'

export interface LimitTrendWindow {
  id: LimitTrendWindowId
  label: string
  /** [time in ms, share used in %], oldest first. */
  points: Array<[number, number]>
  /** When the window reset, in ms. */
  resets: number[]
  /** When the current window resets, if one is running. */
  nextReset?: number
}

export interface LimitTrend {
  /** The provider, or `provider#account` for one sign-in of a provider that reads several. */
  id: string
  label: string
  windows: LimitTrendWindow[]
}

export interface LimitTrendsResponse {
  trends: LimitTrend[]
  /**
   * The providers whose sign-ins each have their own trend here (`accountTrendProviders`), by the answering computer's
   * own sign-ins: their provider-wide trend is not charted beside them. Another computer's page reads it from this.
   */
  accounts?: string[]
}

/**
 * The providers among `providers` whose sign-ins each have their own trend in `trends` (`provider#account`, or one of
 * its model groups, `provider#account#group`). A provider-wide trend `provider` from before is left out beside them.
 */
export function accountTrendProviders(
  trends: ReadonlyArray<Pick<LimitTrend, 'id'>>,
  providers: ReadonlyArray<{ id: string; accounts?: ReadonlyArray<{ id: string }> }>
): string[] {
  return providers
    .filter((provider) => provider.accounts?.some((account) => trends.some((trend) => trend.id === `${provider.id}#${account.id}` || trend.id.startsWith(`${provider.id}#${account.id}#`))))
    .map((provider) => provider.id)
}

/** How long each window lasts, for its even-pace line. */
export const LIMIT_WINDOW_MS: Record<LimitTrendWindowId, number> = {
  five_hour: 5 * 3_600_000,
  seven_day: 7 * 86_400_000
}

export const LIMIT_TREND_SPAN_MS: Record<LimitTrendRange, number> = {
  '24h': 24 * 3_600_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000
}
