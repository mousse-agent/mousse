/** The shell a terminal starts, and what of its output a view that shows it again gets. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_PTY_SCROLLBACK_CHARS, PtyManager } from '../../src/mms/terminals/PtyManager'

function terminals() {
  const started: Array<{ file: string; args: string[] | string; options: Record<string, any> }> = []
  let print: (data: string) => void = () => undefined
  const manager = new PtyManager({
    treeSignaler: { signal() {} },
    spawnPty: ((file: string, args: string[], options: Record<string, unknown>) => {
      started.push({ file, args, options })
      return { pid: 0, process: file, write() {}, resize() {}, kill() {}, onData: (listener: typeof print) => { print = listener }, onExit() {} }
    }) as never
  })
  return { manager, started, print: (data: string) => print(data) }
}

afterEach(() => vi.unstubAllEnvs())

describe('a terminal\'s shell', () => {
  it.runIf(process.platform !== 'win32')('is the person\'s own, started as this system\'s terminals start it, at the size of its view', () => {
    vi.stubEnv('SHELL', '/bin/zsh')
    vi.stubEnv('CLAUDECODE', '1')
    const { manager, started } = terminals()
    manager.create('shell', '/', { cols: 91, rows: 17 })
    expect(started[0]).toMatchObject({
      file: '/bin/zsh',
      args: process.platform === 'darwin' ? ['-l'] : [],
      options: { name: 'xterm-256color', cwd: '/', cols: 91, rows: 17, env: { SHELL: '/bin/zsh', COLORTERM: 'truecolor', TERM_PROGRAM: 'Mousse' } }
    })
    expect(started[0]!.options.env).not.toHaveProperty('CLAUDECODE')
  })
})

describe('output shown again', () => {
  it('is every chunk after the one named while they are kept', () => {
    const { manager, print } = terminals()
    const id = manager.create('shell', '/')
    for (const data of ['a', 'b', 'c']) print(data)
    expect(manager.getOutputSince(id, 0)).toEqual({ sequence: 3, gap: false, chunks: [{ sequence: 1, data: 'a' }, { sequence: 2, data: 'b' }, { sequence: 3, data: 'c' }] })
    expect(manager.getOutputSince(id, 2).chunks).toEqual([{ sequence: 3, data: 'c' }])
    expect(manager.getOutputSince(id, 3).chunks).toEqual([])
  })

  it('is the recent output once some is gone, in the modes the program had set before it', () => {
    const { manager, print } = terminals()
    const id = manager.create('shell', '/')
    // Two modes on, one of them off again: a full-screen program that reads the mouse and pastes.
    print('\u001b[?1049;2004h\u001b[?1000h')
    print('\u001b[?1000l')
    const line = `${'x'.repeat(999)}\n`
    for (let sent = 0; sent <= MAX_PTY_SCROLLBACK_CHARS; sent += line.length) print(line)
    const past = manager.getOutputSince(id, 0)
    expect(past).toMatchObject({ gap: true, chunks: [] })
    expect(past.scrollback!.startsWith('\u001b[?1049h\u001b[?2004h\u001b[?1000lx')).toBe(true)
    expect(past.scrollback!.length).toBeLessThan(MAX_PTY_SCROLLBACK_CHARS + 100)
    // It still ends with the newest chunks, so one who missed only the last of them is told which part is new.
    print('last')
    expect(manager.keptChunkLengths(id).slice(-2)).toEqual([line.length, 'last'.length])
    expect(manager.getScrollback(id).endsWith(`${line}last`)).toBe(true)
  })

  it.each([
    ['a mode', '\u001b[?1049h'],
    ['a character set', '\u001b(B'],
    ['a title', '\u001b]0;my title\u0007'],
    ['a link', '\u001b]8;;https://example.com\u001b\\'],
    ['an emoji', '\u{1f600}'],
    ['a color in its short form', '\u009b31m'],
    ['a title in its short form', '\u009d0;my title\u009c']
  ])('never starts in the middle of %s', (_what, whole) => {
    // The limit falls at each place inside it in turn.
    for (let kept = 1; kept < whole.length; kept++) {
      const { manager, print } = terminals()
      const id = manager.create('shell', '/')
      print(`before${whole}`)
      print('y'.repeat(MAX_PTY_SCROLLBACK_CHARS - kept))
      expect(manager.getScrollback(id).startsWith(`${whole}y`)).toBe(true)
    }
  })

  it('cuts a sequence that never ends, rather than keep all of it, and still between two characters', () => {
    const { manager, print } = terminals()
    const id = manager.create('shell', '/')
    print('\u001b]0;')
    for (let i = 0; i < 6; i++) print('\u{1f600}'.repeat(25_000))
    // Now it is too long to keep whole, and the limit falls between the two halves of a character.
    print(`${'\u{1f600}'.repeat(25_000)}y`)
    const kept = manager.getScrollback(id)
    expect(kept.length).toBeLessThan(MAX_PTY_SCROLLBACK_CHARS + 65_000)
    expect(kept.isWellFormed()).toBe(true)
  })

  it('leaves out the modes a full reset ended', () => {
    const { manager, print } = terminals()
    const id = manager.create('shell', '/')
    print('\u001b[?1049h\u001b[?25l\u001bc\u001b[?2004h')
    print('y'.repeat(MAX_PTY_SCROLLBACK_CHARS))
    expect(manager.getScrollback(id).startsWith('\u001b[?2004hy')).toBe(true)
  })
})
