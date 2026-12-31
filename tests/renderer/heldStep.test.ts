import { describe, expect, it } from 'vitest'
import { EMPTY_LINE, holdStep, type HeldLine, type HeldStep } from '../../src/renderer/chat/components/agent-elements/held-step'

const thinking: HeldStep = { kind: 'thinking', label: 'Thinking…' }
const run = (file: string): HeldStep => ({ kind: 'running-tool', label: 'Running', detail: file, tool: 'tool-Bash' })
const ran = (file: string): HeldStep => ({ kind: 'ran-tool', label: 'Ran', detail: file, tool: 'tool-Bash' })
const preparing: HeldStep = { kind: 'preparing-tool', label: 'Preparing', tool: 'tool-Bash' }
const headline = (detail: string): HeldStep => ({ kind: 'headline', label: '', detail })
const stopping: HeldStep = { kind: 'stopping', label: 'Stopping…' }

/** What the line shows as the turn's step goes through `steps` (from when, which), and when, looking again only when it says to. */
function shown(steps: Array<[number, HeldStep | null]>): string[] {
  const out: string[] = []
  let line: HeldLine<HeldStep> = EMPTY_LINE
  steps.forEach(([from, step], index) => {
    const until = steps[index + 1]?.[0] ?? Infinity
    for (let now: number | undefined = from; now !== undefined && now < until;) {
      const held = holdStep(line, step, now)
      line = held.line
      const text = line.shown ? `${line.shown.label} ${line.shown.detail ?? ''}`.trim() : '-'
      if (out.at(-1)?.split(': ')[1] !== text) out.push(`${now}: ${text}`)
      now = held.again === undefined ? undefined : now + held.again
    }
  })
  return out
}

describe('a line that holds each step long enough to read', () => {
  it.each<{ when: string; steps: Array<[number, HeldStep | null]>; line: string[] }>([
    {
      when: 'steps come faster than they can be read: it goes to the newest, not through each',
      steps: [[0, run('a')], [100, run('b')], [200, run('c')], [300, run('d')]],
      line: ['0: Running a', '620: Running d'],
    },
    {
      when: 'a blink of thinking comes between two calls: it is left out',
      steps: [[0, run('a')], [700, thinking], [900, run('b')]],
      line: ['0: Running a', '900: Running b'],
    },
    {
      when: 'thinking lasts: it shows, and the call before it is not lost',
      steps: [[0, run('a')], [100, run('b')], [500, thinking]],
      line: ['0: Running a', '620: Running b', '1240: Thinking…'],
    },
    {
      when: 'two steps take turns: it stays on one until the turns end',
      steps: [[0, run('a')], [700, run('b')], [900, run('a')], [1100, run('b')], [1300, run('a')], [1500, run('b')], [1700, run('a')]],
      line: ['0: Running a', '700: Running b', '2100: Running a'],
    },
    {
      when: 'the same call gets further: each word of it shows sooner',
      steps: [[0, preparing], [50, run('a')], [100, ran('a')]],
      line: ['0: Preparing', '350: Ran a'],
    },
    {
      when: 'there is nothing to say, a first step comes, or the turn is stopped: at once',
      steps: [[0, run('a')], [50, null], [60, run('b')], [100, stopping]],
      line: ['0: Running a', '50: -', '60: Running b', '100: Stopping…'],
    },
    {
      when: 'a headline is still being written: each word shows as it comes, and the next headline waits its turn whole',
      steps: [[0, headline('Read')], [50, headline('Read the `docs')], [100, headline('Read the docs first')], [200, headline('Then')], [250, headline('Then test')]],
      line: ['0: Read', '50: Read the `docs', '100: Read the docs first', '620: Then test'],
    },
  ])('$when', ({ steps, line }) => {
    expect(shown(steps)).toEqual(line)
  })
})
