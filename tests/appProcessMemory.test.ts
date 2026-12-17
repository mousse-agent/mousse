import { describe, expect, it } from 'vitest'
import { sendAppReport } from '../src/main/diagnostics/appProcesses'
import { parseTopMemory } from '../src/mms/diagnostics/processMemory'
import type { WindowCounters } from '../src/shared/diagnostics/profiler'

describe("reading macOS footprints from top", () => {
  it('reads MEM in each unit and skips the header', () => {
    // Recorded from `top -l 1 -stats pid,mem -pid ...` on macOS 26.6.2; the last two rows (B, and the +/- that older
    // releases append) are hand-authored.
    const text = [
      'Processes: 453 total, 5 running, 448 sleeping, 2687 threads ',
      'PhysMem: 15G used (3214M wired, 7221M compressor), 111M unused.',
      '',
      'PID    MEM  ',
      '97874  2402M',
      '17884  7201K',
      '74120  947M ',
      '301    512B',
      '302    12M+'
    ].join('\n')
    expect(parseTopMemory(text)).toEqual(new Map([[97874, 2402], [17884, 7], [74120, 947], [301, 0], [302, 12]]))
  })
})

describe('sending the report to a service from before the window caches had sizes', () => {
  const counters = { domNodes: 1, mountedTurns: 1, mountedRows: 1, images: 0, imagesDecodedMbEstimated: 0, canvases: 0, canvasMbEstimated: 0, webglContexts: 0, browserTabs: 0, jsHeapUsedMb: 1, jsHeapTotalMb: 2 }
  const sized: WindowCounters = { ...counters, caches: { codeHighlight: { entries: 3, kbEstimated: 2_048, limitKb: 51_200 }, other: { entries: 2, limit: 10 } } }
  const refusal = (code: string) => Object.assign(new Error('refused'), { code })

  it('sends again without the cache sizes when the service refuses a field it does not know', async () => {
    const sent: unknown[] = []
    await sendAppReport(async (report) => {
      sent.push(report)
      if (sent.length === 1) throw refusal('unknown_field')
    }, { processes: [], windows: [sized] })
    expect(sent).toHaveLength(2)
    expect((sent[1] as { windows: WindowCounters[] }).windows).toEqual([{ ...counters, caches: { codeHighlight: { entries: 3 }, other: { entries: 2, limit: 10 } } }])
  })

  it("sends again without a window's Blink numbers and the footprint's read time when the service does not know them", async () => {
    const sent: Array<Record<string, unknown>> = []
    const window = { kind: 'renderer' as const, role: 'window' as const, rss: 900, private: 2_155, heapUsed: 140, blinkUsed: 45, blinkTotal: 1_584, resourcesMb: 30 }
    const hints = { windows: [], surfaceMb: 0, acrylic: false, views: { applet: 0, browser: 0, devtools: 0 }, webglContexts: 0, canvases: 0, footprintMs: 180 }
    await sendAppReport(async (report) => {
      sent.push(report)
      if (sent.length === 1) throw refusal('unknown_field')
    }, { processes: [window], hints })
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual({ processes: [{ kind: 'renderer', role: 'window', rss: 900, private: 2_155, heapUsed: 140 }], hints: { ...hints, footprintMs: undefined } })
    expect('footprintMs' in (sent[1].hints as object)).toBe(false)
  })

  it('sends once when the service takes it, and passes any other refusal on', async () => {
    let calls = 0
    await sendAppReport(async () => { calls += 1 }, { processes: [], windows: [sized] })
    expect(calls).toBe(1)
    await expect(sendAppReport(async () => { throw refusal('unavailable') }, { processes: [], windows: [sized] })).rejects.toMatchObject({ code: 'unavailable' })
    // Without the sizes there is nothing to drop: the refusal stands.
    await expect(sendAppReport(async () => { throw refusal('unknown_field') }, { processes: [], windows: [{ ...counters, caches: {} }] })).rejects.toMatchObject({ code: 'unknown_field' })
  })

  it('retries once only, and passes the refusal on when the report without sizes is refused too', async () => {
    let calls = 0
    const second = refusal('unknown_field')
    const failing = sendAppReport(async () => {
      calls += 1
      throw calls === 1 ? refusal('unknown_field') : second
    }, { processes: [], windows: [sized] })
    await expect(failing).rejects.toBe(second)
    expect(calls).toBe(2)
  })
})
