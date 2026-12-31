import type { ApiUsage } from '../../shared/providerAuth'
import { apiAmount, apiUsageDays } from '../lib/apiUsage'
import { compactMoney, compactNumber, niceScale } from '../lib/usageHistory'
import { UsageAreaChart, type ChartTip } from './UsageAreaChart'

const DAY = 86_400_000
/** The chart's days are UTC days, as the providers count them. */
const utcDay = (at: number) => new Date(at).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' })
const MOUSSE_COLOR = 'var(--accent)'
/** One per key, in this order: OpenRouter's and Vercel's, each with a second one when speech uses another key. */
const KEY_COLORS = ['var(--hue-5)', 'var(--hue-2)', 'var(--hue-4)', 'var(--hue-6)']

/** API keys' use per day, in the limit trends' place and chart: each key's by every app, and Mousse's own over them all. */
export function ApiUsageTrends({ keys, days: range, source, now = Date.now() }: {
  keys: ReadonlyArray<{ label: string; usage: ApiUsage }>
  /** How many days to show; undefined for a range shorter than a day's reading. */
  days: number | undefined
  source?: string
  now?: number
}) {
  const unit = keys[0]?.usage.unit ?? 'USD'
  const read = range === undefined ? [] : keys.map(({ label, usage }) => ({ label, usage, days: apiUsageDays(usage, now, range) }))
  const start = read[0]?.days.start ?? 0
  const own = read.filter(({ usage }) => usage.mousse)
  const lines = [
    ...read.filter(({ usage }) => usage.history || usage.tracking).map(({ label, days }, i) => ({
      id: `apps-${i}`, label: read.length > 1 ? `All apps, ${label}` : 'All apps', color: KEY_COLORS[i % KEY_COLORS.length]!, values: days.provider, spans: days.spans
    })),
    ...(own.length ? [{
      id: 'mousse', label: own.some(({ usage }) => usage.mousse!.estimate) ? 'Mousse, by list price' : 'Mousse', color: MOUSSE_COLOR, spans: undefined,
      values: Array.from({ length: range! }, (_, i) => {
        const known = own.map(({ days }) => days.mousse[i]).filter((value): value is number => typeof value === 'number')
        return known.length ? known.reduce((sum, value) => sum + value, 0) : null
      })
    }] : [])
  ]
  const top = Math.max(0, ...lines.flatMap(({ values }) => values.map((value) => value ?? 0)))
  const label = (index: number) => utcDay(start + index * DAY)
  const tipAt = (index: number): ChartTip => ({
    head: <span>{label(index)}</span>,
    rows: lines.flatMap(({ id, label: name, color, values, spans }) => {
      const value = values[index]
      const span = spans?.get(index)
      if (typeof value === 'number') return [{ key: id, color, name, cells: <span>{apiAmount(value, unit)}</span> }]
      return span ? [{ key: id, color, name, cells: <span>{apiAmount(span.used, unit)} since {utcDay(span.from)}</span> }] : []
    }),
    empty: 'No reading'
  })
  const gaps = read.some(({ days }) => days.provider.some((value, i) => value === null && i > 0 && days.provider[i - 1] !== null))
  const alone = (values: ReadonlyArray<number | null>, i: number) => values[i] != null && values[i - 1] == null && values[i + 1] == null
  return <section className="usage-limit-trends" aria-label="Usage trends" data-testid="usage-api-trends">
    <div className={`usage-history-card${lines.length ? '' : ' usage-chart-empty'}`}>
      {lines.length === 0
        ? <p className="settings-muted">{range === undefined ? 'Kept per day. Pick 7 or 30 days.' : 'No readings yet'}</p>
        : <UsageAreaChart
          count={range!}
          series={lines}
          stacked={false}
          scale={{ ticks: niceScale(top), format: unit === 'USD' ? compactMoney : compactNumber }}
          ariaLabel={`${unit === 'USD' ? 'Spending' : 'Credits used'} per day, last ${range} days`}
          xLabel={(index) => (index === range! - 1 ? 'Now' : label(index))}
          tipAt={tipAt}
          // A day between two gaps has no line to belong to.
          overlay={({ xAt, yOf }) => lines.flatMap(({ id, color, values }) => values.map((value, i) =>
            alone(values, i) ? <circle key={`${id}-${i}`} cx={xAt(i)} cy={yOf(value!)} r={3} fill={color} /> : null))}
          readout={<span className="usage-limit-trends-legend">
            <span>{unit === 'USD' ? 'Spent' : 'Credits'} per day, UTC</span>
            {lines.map((line) => <span key={line.id} className="usage-limit-legend-item">
              <span className="usage-limit-legend-line" style={{ background: line.color }} aria-hidden="true" />{line.label}
            </span>)}
            {gaps && <span>Gaps have no reading</span>}
            {source && <span>{source} only</span>}
          </span>}
        />}
    </div>
  </section>
}
