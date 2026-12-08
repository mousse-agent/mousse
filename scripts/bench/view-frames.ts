/**
 * Measures a browser view watched from another computer (issue #2706): how many pictures a second reach the viewer
 * while the page moves, how old each is when it arrives, and how long the sharp still takes once the page stops. It runs
 * the real owner and viewer code (`RemoteThreadBrowsers`, `RemoteViews`, `ViewSender`) over an in-memory link with a
 * one-way delay and a bandwidth each way, whose stream holds its producer back once 1 MiB waits to leave (the helper's
 * `appStreamQueueBytes`). The page is modelled the way `WatchedBrowser` hands pictures to a view: one on its way, the
 * newest waiting, at most `fps` a second.
 *
 *   npx esbuild scripts/bench/view-frames.ts --bundle --platform=node --format=esm --packages=external --outfile=<dir>/bench.mjs
 *   node <dir>/bench.mjs <screenshot at 1x.png> <screenshot at 2x.png>
 *
 * Picture sizes are those of the two screenshots (a 1,280 by 720 page at 1x and 2x) as JPEG at the qualities used.
 * Before: 1,280 px at quality 60, 5 a second, no acks, the still 300 ms after the page stops. After: quality 70, 15 a
 * second (30 while the person uses it), acks, the still after 150 ms, at 1,280 px and at the 2,560 px of a 2x screen.
 */
import sharp from 'sharp'
import { Channel, type EngineStream } from '../../src/mms/netEngine/session/transport'
import { RemoteThreadBrowsers, type RemoteThreadBrowsersPort } from '../../src/mms/bridge/remote/RemoteThreadBrowsers'
import { RemoteViews } from '../../src/mms/bridge/routed/remoteViews'
import type { ThreadBrowserFrameEvent, ThreadBrowserView } from '../../src/shared/browser/threadView'
import type { EngineCaller } from '../../src/mms/net/contracts'
import type { NodeId } from '../../src/shared/net'

const QUEUE_BYTES = 1024 * 1024
const MOTION_MS = Number(process.env.BENCH_MOTION_MS ?? 6_000)
const STILL_WAIT_MS = 3_000

interface Link { name: string; rttMs: number; bytesPerSecond: number }
const LINKS: Link[] = [
  { name: 'LAN', rttMs: 2, bytesPerSecond: 50e6 },
  { name: 'Tailscale, 40 ms', rttMs: 40, bytesPerSecond: 10e6 },
  { name: 'Relay, 150 ms', rttMs: 150, bytesPerSecond: 4e6 },
  { name: 'Slow, 100 ms, 5 Mbit/s', rttMs: 100, bytesPerSecond: 0.625e6 }
]

interface Config { name: string; fps: number; frameBytes: number; stillBytes: number; settleMs: number; acks: boolean }

/** One direction of a stream: bytes leave at the link's rate, arrive `delay` later, in order. */
class Pipe {
  private busyUntil = 0
  private backlog = 0
  private readonly waiters: Array<() => void> = []
  constructor(private readonly link: Link, private readonly deliver: (bytes: Uint8Array) => void) {}
  write(bytes: Uint8Array): void {
    const now = performance.now()
    const leaves = Math.max(now, this.busyUntil) + (bytes.length / this.link.bytesPerSecond) * 1000
    this.busyUntil = leaves
    this.backlog += bytes.length
    const copy = Uint8Array.from(bytes)
    setTimeout(() => {
      this.backlog -= copy.length
      while (this.waiters.length && this.backlog < QUEUE_BYTES) this.waiters.shift()!()
    }, leaves - now)
    setTimeout(() => this.deliver(copy), leaves - now + this.link.rttMs / 2)
  }
  ready(): Promise<void> {
    if (this.backlog < QUEUE_BYTES) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push(resolve))
  }
}

/** Both ends of one stream over the link. */
function streamPair(link: Link): [EngineStream, EngineStream] {
  const listeners: Array<Array<(bytes: Uint8Array) => void>> = [[], []]
  const ends: Array<Array<(reason?: string) => void>> = [[], []]
  const pipes = [new Pipe(link, (bytes) => listeners[1]!.forEach((listener) => listener(bytes))), new Pipe(link, (bytes) => listeners[0]!.forEach((listener) => listener(bytes)))]
  const side = (i: 0 | 1): EngineStream => ({
    label: 'mousse.rpc',
    write: (bytes) => pipes[i]!.write(bytes),
    end: () => ends[1 - i]!.forEach((listener) => listener()),
    reset: (reason) => ends[1 - i]!.forEach((listener) => listener(reason ?? 'reset')),
    ready: () => pipes[i]!.ready(),
    onData: (listener) => void listeners[i]!.push(listener),
    onEnd: (listener) => void ends[i]!.push(listener)
  })
  return [side(0), side(1)]
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const percentile = (values: number[], p: number) => {
  if (!values.length) return NaN
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]!
}

async function run(link: Link, config: Config) {
  const [viewerEnd, ownerEnd] = streamPair(link)
  // The page: a new picture every 1/30 s while it moves (an animation, a scroll), then still; the sharp still after.
  let emit: ((event: ThreadBrowserFrameEvent) => Promise<void>) | undefined
  const port: RemoteThreadBrowsersPort = {
    view: async () => ({ open: true, control: 'bot' }),
    watch: async (_threadId, _watchId, input) => {
      emit = input.emit
      return { open: true, control: 'bot' } satisfies ThreadBrowserView
    },
    unwatch: () => undefined,
    hold: async () => ({ browser: { open: true, control: 'bot' } }),
    send: async () => ({ acks: [], lastSeq: 0 }),
    endHoldsOf: async () => undefined
  }
  const owner = new RemoteThreadBrowsers({ browsers: () => port, admit: () => undefined, mayUse: () => undefined })
  const ownerChannel = new Channel(ownerEnd)
  ownerChannel.onMessage(owner.accept({ node: 'nod_viewer' } as unknown as EngineCaller, ownerChannel))
  const shown: Array<{ at: number; arrived: number; sharp: boolean; bytes: number }> = []
  const views = new RemoteViews({ open: () => viewerEnd, status: () => undefined, online: () => true, computer: (node) => ({ node, name: 'Owner' }) }, {
    watch: (threadId, input) => ({ t: 'browser.watch', threadId, watchId: input.watchId, width: input.width, fps: input.fps, ...(config.acks ? { acks: 1 } : {}) }),
    answer: (_node, browser) => ({ browser: browser as ThreadBrowserView }),
    event: 'browser.view.frame',
    field: 'threadId',
    outdated: () => new Error('outdated')
  })
  const window = {
    id: 'w',
    emit: (_type: string, data: unknown) => {
      const event = data as ThreadBrowserFrameEvent
      if (event.frame) shown.push({ at: event.frame.at, arrived: performance.now(), sharp: Boolean(event.frame.sharp), bytes: Math.round(event.frame.data.length * 0.75) })
    }
  }
  await views.watch(window, 'nod_owner' as NodeId, 'thread', { watchId: 'w1', width: 2560, fps: config.fps })

  // `WatchedBrowser.deliver`: one picture on its way, the newest waiting, at most `fps` a second.
  let delivering = false
  let waiting: ThreadBrowserFrameEvent | undefined
  let lastSent = -Infinity
  let timer: ReturnType<typeof setTimeout> | undefined
  const deliver = (): void => {
    if (delivering || !waiting) return
    const wait = lastSent + 1000 / config.fps - performance.now()
    if (wait > 0) {
      timer ??= setTimeout(() => { timer = undefined; deliver() }, wait)
      return
    }
    const event = waiting
    waiting = undefined
    delivering = true
    lastSent = performance.now()
    void emit!(event).catch(() => undefined).finally(() => { delivering = false; deliver() })
  }
  const paint = (bytes: number, sharp: boolean) => {
    const size = Math.round(bytes * (sharp ? 1 : 0.85 + Math.random() * 0.3))
    waiting = { threadId: 'thread', watchId: 'w1', frame: { data: Buffer.alloc(size, 7).toString('base64'), mimeType: 'image/jpeg', width: 1280, height: 720, at: performance.now(), ...(sharp ? { sharp: true } : {}) } }
    deliver()
  }
  const start = performance.now()
  let painted = 0
  while (performance.now() - start < MOTION_MS) {
    paint(config.frameBytes, false)
    painted += 1
    await sleep(1000 / 30)
  }
  const stopped = performance.now()
  await sleep(config.settleMs)
  paint(config.stillBytes, true)
  await sleep(STILL_WAIT_MS)
  const moving = shown.filter((frame) => !frame.sharp && frame.arrived <= stopped + 2_000)
  const ages = moving.filter((frame) => frame.at >= start + 1_000).map((frame) => frame.arrived - frame.at)
  const still = shown.find((frame) => frame.sharp)
  views.close()
  owner.close()
  await sleep(50)
  return {
    fps: moving.filter((frame) => frame.arrived <= stopped).length / (MOTION_MS / 1000),
    ageMedian: percentile(ages, 0.5),
    ageP95: percentile(ages, 0.95),
    still: still ? still.arrived - stopped : NaN,
    painted
  }
}

async function jpegBytes(png: string, quality: number): Promise<number> {
  return (await sharp(png).jpeg({ quality }).toBuffer()).length
}

const [x1, x2] = process.argv.slice(2)
if (!x1 || !x2) throw new Error('Pass a screenshot of a 1,280 by 720 page at 1x and at 2x.')
const sizes = {
  q60x1: await jpegBytes(x1, 60), q70x1: await jpegBytes(x1, 70), q90x1: await jpegBytes(x1, 90),
  q70x2: await jpegBytes(x2, 70), q90x2: await jpegBytes(x2, 90)
}
console.log('JPEG bytes:', JSON.stringify(sizes))
const CONFIGS: Config[] = [
  { name: 'before (1,280 px, q60, 5/s, no acks, still at 300 ms)', fps: 5, frameBytes: sizes.q60x1, stillBytes: sizes.q90x1, settleMs: 300, acks: false },
  { name: 'after, watching (1,280 px, q70, 15/s, acks, still at 150 ms)', fps: 15, frameBytes: sizes.q70x1, stillBytes: sizes.q90x1, settleMs: 150, acks: true },
  { name: 'after, using it (1,280 px, q70, 30/s)', fps: 30, frameBytes: sizes.q70x1, stillBytes: sizes.q90x1, settleMs: 150, acks: true },
  { name: 'after, 2x screen (2,560 px, q70, 15/s)', fps: 15, frameBytes: sizes.q70x2, stillBytes: sizes.q90x2, settleMs: 150, acks: true },
  { name: 'no acks at the new rate (2,560 px, 15/s): what pacing prevents', fps: 15, frameBytes: sizes.q70x2, stillBytes: sizes.q90x2, settleMs: 150, acks: false }
]
console.log('| Link | Config | Pictures/s | Age median (ms) | Age p95 (ms) | Still after stop (ms) |')
console.log('| --- | --- | --- | --- | --- | --- |')
for (const link of LINKS)
  for (const config of CONFIGS) {
    const result = await run(link, config)
    console.log(`| ${link.name} | ${config.name} | ${result.fps.toFixed(1)} | ${Math.round(result.ageMedian)} | ${Math.round(result.ageP95)} | ${Math.round(result.still)} |`)
  }
process.exit(0)
