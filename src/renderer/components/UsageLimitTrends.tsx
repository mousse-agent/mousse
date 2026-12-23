import { LIMIT_WINDOW_MS, type LimitTrend, type LimitTrendRange, type LimitTrendWindowId } from '../../shared/limitTrends'
import { TREND_BUCKETS, trendBucketStarts, trendMaxAge, trendValues } from '../lib/limitTrends'
import { DelayedLoader } from './ui/DelayedLoader'
import { UsageAreaChart, type ChartGeometry } from './UsageAreaChart'

const COLOR: Record<LimitTrendWindowId, string> = {
  five_hour: 'var(--accent)',
  seven_day: 'var(--hue-5)'
}
const SCALE = { ticks: [25, 50, 75, 100], format: (value: number) => `${value}%` }
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const two = (value: number) => String(value).padStart(2, '0')
const clock = (at: Date) => `${two(at.getHours())}:${two(at.getMinutes())}`
const day = (at: Date) => `${MONTHS[at.getMonth()]} ${at.getDate()}`

/** A step's name: its time across a day, its date across a month, both across a week. */
function stepLabel(ms: number, range: LimitTrendRange): string {
  const at = new Date(ms)
  return range === '24h' ? clock(at) : range === '30d' ? day(at) : `${day(at)}, ${clock(at)}`
}

export interface UsageLimitTrendsProps {
  trends: readonly LimitTrend[]
  range: LimitTrendRange
  source?: string
  empty: string
  loading?: boolean
  accounts?: boolean
  now?: number
}

/**
 * The average share left across the accounts reporting a limit, counted as the summary under the chart counts it:
 * the 5-hour limit leaves out accounts whose weekly limit is used up, and is 0% when every account's is.
 */
function averageLeft(windows: ReadonlyArray<{ values: Array<number | null>; weekly?: Array<number | null> }>, count: number) {
  return Array.from({ length: count }, (_, index) => {
    let reporting = 0
    let accounts = 0
    let left = 0
    for (const window of windows) {
      const used = window.values[index]
      if (used == null) continue
      reporting++
      if ((window.weekly?.[index] ?? 0) >= 100) continue
      accounts++
      left += 100 - used
    }
    return reporting ? { left: accounts ? left / accounts : 0, accounts } : null
  })
}

/** The 5-hour and weekly limits over time for the selected provider. */
export function UsageLimitTrends({ trends, range, source, empty, loading, accounts, now = Date.now() }: UsageLimitTrendsProps) {
  const combined = trends.length > 1
  const unit = accounts ? 'accounts' : 'limits'
  const starts = trendBucketStarts(range, now)
  const from = starts[0]!
  const span = TREND_BUCKETS[range].count * TREND_BUCKETS[range].ms
  const readings = trends.map((trend) => trend.windows.map((window) => ({
    ...window,
    values: trendValues(window, starts, now, combined ? trendMaxAge(range) : undefined)
  })))
  const windows = readings.flat()
  // Put the weekly area under the 5-hour area.
  const series = (['seven_day', 'five_hour'] as const).flatMap((id) => {
    const matching = windows.filter((window) => window.id === id)
    const first = matching[0]
    if (!first) return []
    const averages = combined ? averageLeft(readings.flatMap((entry) => {
      const window = entry.find((window) => window.id === id)
      const weekly = id === 'five_hour' ? entry.find((window) => window.id === 'seven_day')?.values : undefined
      return window ? [{ values: window.values, ...(weekly ? { weekly } : {}) }] : []
    }), starts.length) : undefined
    return [{
      id,
      label: range === '30d' && id === 'five_hour' ? '5-hour, daily low' : first.label,
      color: COLOR[id],
      values: averages ? averages.map((average) => average ? average.left : null) : first.values.map((used) => used == null ? null : 100 - used),
      averages
    }]
  })
  const marked = combined ? [] : windows.filter((window) => window.id === 'seven_day' || range === '24h')

  const overlay = ({ xOfShare, yOf }: ChartGeometry) => {
    const xOf = (ms: number) => xOfShare((ms - from) / span)
    return <g className="usage-limit-marks">
      {marked.flatMap((window) => window.resets.map((ms) => <line key={`r-${window.id}-${ms}`} className="usage-limit-reset" x1={xOf(ms)} x2={xOf(ms)} y1={0} y2={yOf(0)} style={{ stroke: COLOR[window.id] }} />))}
      {/* Even pace: in each window, a straight line from all of it left at its start to none at its reset. */}
      {marked.flatMap((window) => {
        const length = LIMIT_WINDOW_MS[window.id]
        return [...window.resets, ...(window.nextReset ? [window.nextReset] : [])].flatMap((end) => {
          const start = end - length
          const a = Math.max(start, from)
          const b = Math.min(end, now)
          if (b <= a) return []
          const leftAt = (ms: number) => 100 - ((ms - start) / length) * 100
          return [<line key={`p-${window.id}-${end}`} className="usage-limit-pace" x1={xOf(a)} y1={yOf(leftAt(a))} x2={xOf(b)} y2={yOf(leftAt(b))} style={{ stroke: COLOR[window.id] }} />]
        })
      })}
    </g>
  }

  return <section className="usage-limit-trends" aria-label="Limit trends" data-testid="usage-limit-trends">
    <div className={`usage-history-card${series.length ? '' : ' usage-chart-empty'}`}>
      {series.length === 0
        ? loading
          ? <DelayedLoader label="Reading limit trends" />
          : <p className="settings-muted" data-testid="usage-limit-trends-empty">{empty}</p>
        : <UsageAreaChart
          count={starts.length}
          series={series}
          stacked={false}
          scale={SCALE}
          ariaLabel={`${combined ? `Average share left across reported ${unit}` : 'Share of the 5-hour and weekly limits left'}, last ${range}`}
          xLabel={(index) => (index === starts.length - 1 ? 'Now' : range === '24h' ? clock(new Date(starts[index]!)) : day(new Date(starts[index]!)))}
          tipAt={(index) => ({
            head: <span>{stepLabel(starts[index]!, range)}</span>,
            rows: series.flatMap((entry) => {
              const value = entry.values[index]
              if (value == null) return []
              const average = entry.averages?.[index]
              return [{ key: entry.id, color: entry.color, name: entry.label, cells: <span>{!average
                ? `${Math.round(value)}% left`
                : average.accounts
                  ? `${Math.round(value)}% left on average · ${average.accounts} ${average.accounts === 1 ? unit.slice(0, -1) : unit}`
                  : '0% left · weekly limits used up'}</span> }]
            }),
            empty: 'No reading yet'
          })}
          overlay={overlay}
          readout={<span className="usage-limit-trends-legend">
            {combined && <span>Average left across reported {unit}</span>}
            {series.map((entry) => <span key={entry.id} className="usage-limit-legend-item">
              <span className="usage-limit-legend-line" style={{ background: entry.color }} aria-hidden="true" />{entry.label}
            </span>)}
            {marked.length > 0 && <span className="usage-limit-legend-item"><span className="usage-limit-legend-pace" aria-hidden="true" />Even pace</span>}
            {marked.length > 0 && <span className="usage-limit-legend-item"><span className="usage-limit-legend-reset" aria-hidden="true" />Reset</span>}
            {source && <span>{source} only</span>}
          </span>}
        />}
    </div>
  </section>
}
