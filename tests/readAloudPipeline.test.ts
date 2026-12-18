import { describe, expect, it, vi } from 'vitest'
import { AudioQueuePlayer, PauseGate, transitionReadAloud, trimSilence, type ReadAloudEvent, type ReadAloudStatus } from '../src/renderer/readAloud/playback'
import { markdownToSpeechChunks, markdownToSpeechText } from '../src/renderer/readAloud/speechText'

vi.mock('../src/renderer/speech/audioLevels', () => ({
  createLevelMeter: () => ({ analyser: { connect: () => undefined }, levels: () => [] })
}))

describe('markdownToSpeechChunks (single pure pipeline)', () => {
  it('removes punctuation garbage, nested brackets, URLs, paths, IDs, flags, emojis, and code blocks', () => {
    const cases: Array<[string, RegExp[]]> = [
      ['Merged opencode-rune ([#70567](https://github.com/org/repo/pull/70567), "delete electron").', [/[()[\]{}«»]/, /https?:/]],
      ['Commit on **2026-11-12** (`97352a9c5`, `dbf2a25..e1205da`) in `/home/user/projects/mousse-browser-zero`.', [/[`()[\]{}]/, /97352a9c5/, /\/home\//, /20 26/]],
      ['[Attached files: image-1.webp (/tmp/mousse-attachments/821646cd-6828-4060-addc-d4e5f6a7b8c9-image-1.webp)]\n\nWhy?', [/Attached files/i, /\/tmp\//, /821646cd/]],
      ['All 100 frames at 1280×720 took 25 ms (95th pct 62 ms).', [/×/, /[()]/, /\b1280\b/]],
      ['⚠ Quota reached. Resets in 3h3m59s.', [/⚠/, /3h3m59s/]],
      ['Animation: 665–884 ms → ~300 ms in [PR #3378](https://github.com/mousse-agent/mousse/pull/3378).', [/[:→–~[\]()]/, /https?:/]],
      ['```ts\nconst x = 1 + 2\n```\nDone.', [/const x/, /Code block omitted/i]],
      ['| Tool | Cost |\n|---|---|\n| CSS (old) | Low |\n| Web Animations | Very low |', [/\|/, /---/, /[()]/]],
      ['Measured on SC117 `UD-IQ4_XS` (`--vram-reserve-mib 1536`, `--kv k8v4`).', [/--vram/, /--kv/, /[`()]/]]
    ]

    for (const [markdown, forbidden] of cases) {
      const spoken = markdownToSpeechText(markdown)
      expect(spoken.length, `expected spoken text for: ${markdown}`).toBeGreaterThan(0)
      for (const pattern of forbidden) {
        expect(spoken, `pattern ${pattern} leaked into: ${spoken}`).not.toMatch(pattern)
      }
    }
  })

  it('produces natural phrasing for dates, durations, dimensions, PR numbers, ranges, slashes, and arrows', () => {
    expect(markdownToSpeechText('On 2026-11-12 it took 3h3m59s.')).toBe('On November twelfth, twenty twenty-six it took three hours, three minutes, and fifty-nine seconds.')
    expect(markdownToSpeechText('1280×720 at 25 ms.')).toBe('One thousand two hundred eighty by seven hundred twenty at twenty-five milliseconds.'.replace(/^O/, 'o'))
    expect(markdownToSpeechText('Fixed [PR #3378](https://example.com): 665–884 ms → ~300 ms.')).toBe(
      'Fixed PR number three thousand three hundred seventy-eight, six hundred sixty-five to eight hundred eighty-four milliseconds to about three hundred milliseconds.'
    )
    expect(markdownToSpeechText('tunnel / tailscale & LAN')).toBe('tunnel or tailscale and LAN.')
    expect(markdownToSpeechText('Short answer: don\'t build your own.')).toBe("Short answer, don't build your own.")
    expect(markdownToSpeechText('Continue in /home/animatrix/projects/agents/mousse-browser-zero.')).toBe('Continue in mousse browser zero.')
    expect(markdownToSpeechText('All tests passed on `8236d7119`.')).toBe('All tests passed.')
  })

  it('returns no chunks for code-only or emoji-only messages', () => {
    expect(markdownToSpeechChunks('```js\nconsole.log(1)\n```')).toEqual([])
    expect(markdownToSpeechChunks('🎉🚀')).toEqual([])
  })

  it('assigns shorter pauses to mid-sentence clauses than paragraphs and never splits inside number words', () => {
    const chunks = markdownToSpeechChunks('All 100 changing frames at 1280×720 showed the expected color.\n\nNext heading\n\nFinal line here.')
    expect(chunks.some((c) => /\b(one|two|seven)\s*$/.test(c.text))).toBe(false)
    expect(chunks[0]!.pauseAfter).toBeLessThan(chunks.at(-2)!.pauseAfter)
  })
})

describe('transitionReadAloud (explicit playback state machine)', () => {
  it('allows only valid transitions and ignores impossible ones', () => {
    const cases: Array<[ReadAloudStatus, ReadAloudEvent, ReadAloudStatus]> = [
      ['idle', 'start', 'loading'],
      ['idle', 'ready', 'idle'],
      ['idle', 'pause', 'idle'],
      ['idle', 'resume', 'idle'],
      ['loading', 'ready', 'playing'],
      ['loading', 'pause', 'paused'],
      ['loading', 'stop', 'idle'],
      ['loading', 'fail', 'idle'],
      ['loading', 'resume', 'loading'],
      ['playing', 'pause', 'paused'],
      ['playing', 'end', 'idle'],
      ['playing', 'stop', 'idle'],
      ['playing', 'resume', 'playing'],
      ['paused', 'resume', 'playing'],
      ['paused', 'stop', 'idle'],
      ['paused', 'end', 'idle'],
      ['paused', 'pause', 'paused']
    ]
    for (const [from, event, expected] of cases) {
      expect(transitionReadAloud(from, event), `${from} + ${event}`).toBe(expected)
    }
  })
})

describe('AudioQueuePlayer & trimSilence', () => {
  it('schedules clips back-to-back with pauseAfter gaps and stops all sources on dispose', () => {
    const scheduled: Array<{ start: number; stop: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> }> = []
    let closed = false
    vi.stubGlobal('AudioContext', class {
      currentTime = 0
      destination = {}
      resume = async () => undefined
      suspend = async () => undefined
      close = async () => { closed = true }
      createBuffer = (_c: number, length: number, rate: number) => ({ duration: length / rate, copyToChannel: () => undefined })
      createBufferSource = () => {
        const node = {
          buffer: null,
          onended: null,
          connect: () => undefined,
          disconnect: vi.fn(),
          stop: vi.fn(),
          start: (at: number) => scheduled.push({ start: at, stop: node.stop, disconnect: node.disconnect })
        }
        return node
      }
    })
    try {
      const controller = new AbortController()
      const onPlaying = vi.fn()
      const player = new AudioQueuePlayer({
        signal: controller.signal,
        onPlaying,
        voice: undefined,
        speed: () => 1,
        pause: new PauseGate(),
        onLevels: () => undefined
      })
      const clip = new Float32Array(24_000).fill(0.2) // 1.0s at 24kHz
      player.enqueue(clip, 24_000, 0.25)
      player.enqueue(clip, 24_000, 0)
      expect(onPlaying).toHaveBeenCalledTimes(1)
      expect(scheduled).toHaveLength(2)
      expect(scheduled[1]!.start - scheduled[0]!.start).toBeCloseTo(1.25, 3)

      player.dispose()
      expect(closed).toBe(true)
      expect(player.activeCount).toBe(0)
      for (const s of scheduled) {
        expect(s.stop).toHaveBeenCalledTimes(1)
        expect(s.disconnect).toHaveBeenCalledTimes(1)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('trims silence padding while keeping short onset and decay cushions', () => {
    const samples = new Float32Array(24_000)
    samples.fill(0.3, 12_000, 14_400) // 0.1s loud in the middle
    const trimmed = trimSilence(samples, 24_000)
    expect(trimmed.length).toBe(2400 + Math.round(0.02 * 24_000) + Math.round(0.06 * 24_000))
  })
})
