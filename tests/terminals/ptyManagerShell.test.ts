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
  })

  it('never starts in the middle of an escape sequence', () => {
    const { manager, print } = terminals()
    const id = manager.create('shell', '/')
    print('\u001b[?1049h')
    // The limit falls inside the sequence: all but 3 of its 8 characters would be dropped.
    print('y'.repeat(MAX_PTY_SCROLLBACK_CHARS - 3))
    expect(manager.getScrollback(id).startsWith('\u001b[?1049hy')).toBe(true)
  })
})
