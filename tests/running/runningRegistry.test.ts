/**
 * What runs for a folder, read from the real computer (`RunningRegistry`): a quick action's dev server in a real Mousse
 * terminal, a background command an agent left running, a server started outside Mousse, and a bot's background
 * command. Each one is a real process listening on a real port, read with the system's own tools (`ps`, and `lsof` on
 * macOS or `ss` on Linux). Windows' listings are covered by the parser rows below, from recorded output shapes.
 */
import { describe, expect, it } from 'vitest'
import { addressesOf, foregroundJob, processTree, runningListText, runningNote, type RunningEntry } from '../../src/mms/running/RunningRegistry'
import {
  elapsedSeconds,
  parseLsofCwds,
  parseLsofListeners,
  parseNetstatListeners,
  parsePosixProcessTable,
  parseSsListeners,
  parseWindowsProcessTable
} from '../../src/mms/running/snapshot'

describe('reading the system\'s listings (output shapes of ps, lsof, ss, netstat and PowerShell; hand-authored)', () => {
  it('ps elapsed times', () => {
    const rows: Array<[string, number | undefined]> = [['05', undefined], ['00:07', 7], ['12:34', 754], ['01:00:00', 3600], ['2-03:04:05', 183_845], ['x', undefined]]
    for (const [text, seconds] of rows) expect(elapsedSeconds(text)).toBe(seconds)
  })

  it('ps rows, with the whole command line and when each started', () => {
    const now = 1_000_000_000
    const rows = parsePosixProcessTable('  501   1   501   501 01:00 /bin/zsh -l\n  777 501   777   501    00:05 node /work/app/node_modules/.bin/vite --port 5173\nnot a row\n', now)
    expect(rows).toEqual([
      { pid: 501, ppid: 1, pgid: 501, tpgid: 501, startedAt: now - 60_000, command: '/bin/zsh -l' },
      { pid: 777, ppid: 501, pgid: 777, tpgid: 501, startedAt: now - 5_000, command: 'node /work/app/node_modules/.bin/vite --port 5173' }
    ])
  })

  it('PowerShell\'s process rows', () => {
    expect(parseWindowsProcessTable('4120 900 1763300000000 "C:\\Program Files\\nodejs\\node.exe" server.js\r\n4 0 0 \r\n')).toEqual([
      { pid: 4120, ppid: 900, startedAt: 1_763_300_000_000, command: '"C:\\Program Files\\nodejs\\node.exe" server.js' },
      { pid: 4, ppid: 0, command: '' }
    ])
  })

  it('listening ports on macOS (lsof), Linux (ss) and Windows (netstat, whatever language it prints states in)', () => {
    expect(parseLsofListeners('p414\nf10\nn*:49171\nf11\nn[::1]:5173\np900\nf3\nn127.0.0.1:3000\n')).toEqual([
      { pid: 414, host: '*', port: 49171 }, { pid: 414, host: '::1', port: 5173 }, { pid: 900, host: '127.0.0.1', port: 3000 }
    ])
    expect(parseSsListeners([
      'LISTEN 0      511        127.0.0.1:5173      0.0.0.0:*    users:(("node",pid=1234,fd=23))',
      'LISTEN 0      4096   127.0.0.53%lo:53        0.0.0.0:*',
      'LISTEN 0      511             [::]:3000         [::]:*    users:(("node",pid=88,fd=20),("node",pid=89,fd=20))'
    ].join('\n'))).toEqual([
      { pid: 1234, host: '127.0.0.1', port: 5173 }, { pid: 88, host: '::', port: 3000 }, { pid: 89, host: '::', port: 3000 }
    ])
    expect(parseNetstatListeners([
      '  Proto  Lokale Adresse         Remoteadresse          Status           PID',
      '  TCP    0.0.0.0:5173           0.0.0.0:0              ABHÖREN          4120',
      '  TCP    127.0.0.1:5173         127.0.0.1:50000        HERGESTELLT      4120',
      '  TCP    [::1]:3000             [::]:0                 LISTENING        88',
      '  UDP    0.0.0.0:5353           *:*                                     77'
    ].join('\r\n'))).toEqual([{ pid: 4120, host: '0.0.0.0', port: 5173 }, { pid: 88, host: '::1', port: 3000 }])
  })

  it('working folders from lsof', () => {
    expect([...parseLsofCwds('p12\nfcwd\nn/Users/me/app\np13\nfcwd\nn/tmp/x y\n')]).toEqual([[12, '/Users/me/app'], [13, '/tmp/x y']])
  })
})

describe('what is told of each entry', () => {
  it('a terminal\'s running command: its foreground group on macOS and Linux, its first child on Windows', () => {
    const rows = [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 20, command: '/bin/zsh' },
      // A prompt helper in its own group never counts.
      { pid: 11, ppid: 10, pgid: 11, tpgid: 20, command: 'gitstatusd' },
      { pid: 20, ppid: 10, pgid: 20, tpgid: 20, command: 'npm run dev' },
      { pid: 21, ppid: 20, pgid: 20, tpgid: 20, command: 'node vite' },
      { pid: 30, ppid: 1, pgid: 30, tpgid: 30, command: '/bin/zsh' },
      { pid: 31, ppid: 30, pgid: 31, tpgid: 30, command: 'gitstatusd' }
    ]
    const tree = processTree(rows)
    expect(foregroundJob(tree, 10, 'darwin')?.pid).toBe(20)
    expect(foregroundJob(tree, 30, 'linux')).toBeUndefined()
    const windows = processTree([
      { pid: 5, ppid: 1, command: 'powershell.exe' },
      { pid: 6, ppid: 5, command: '\\??\\C:\\Windows\\system32\\conhost.exe 0x4' },
      { pid: 7, ppid: 5, command: 'node.exe server.js' }
    ])
    expect(foregroundJob(windows, 5, 'win32')?.pid).toBe(7)
  })

  it('addresses: the ports it listens on, what it printed for one of them in its place; what it printed when no port could be read', () => {
    const own = [{ pid: 1, host: '127.0.0.1', port: 5173 }, { pid: 2, host: '::1', port: 5173 }, { pid: 2, host: '*', port: 24678 }]
    const printed = '\u001b[32m➜\u001b[39m  Local:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/app/\u001b[39m\n'
    expect(addressesOf(own, own, 'Local: http://localhost:5173/app/\n')).toEqual(['http://localhost:5173/app/', 'http://localhost:24678'])
    // Colored the way Vite prints it: the port inside its own color codes.
    expect(addressesOf(own, own, printed)).toEqual(['http://localhost:5173/app/', 'http://localhost:24678'])
    // A printed address of a port nothing listens on is old output: not told.
    expect(addressesOf([], own, 'ready on http://127.0.0.1:9999')).toEqual([])
    // Ports could not be read: what it printed, with 0.0.0.0 as localhost.
    expect(addressesOf([], undefined, 'Listening on http://0.0.0.0:8000')).toEqual(['http://localhost:8000'])
  })

  it('runningNote keeps entries single-line without volatile uptime while runningListText keeps full detail', () => {
    const now = 1_000_000_000
    const entry: RunningEntry = {
      id: 'monitor:bg-1',
      pid: 4242,
      command: 'cd ../work || exit 1\nnpm run build > /tmp/a.log\nnode scripts/verify.mjs tests/\nexit "$?"',
      label: 'Build and verify suite',
      addresses: ['http://localhost:5173'],
      startedAt: now - 12 * 60_000,
      folder: '/work',
      startedBy: { kind: 'outside' }
    }
    const viewer = { folder: '/work' }
    const sources = { thread: () => undefined }
    const note = runningNote([entry], viewer, sources, now)
    const entryLines = note.split('\n').slice(1)
    expect(entryLines).toHaveLength(1)
    expect(entryLines[0]).toContain('Build and verify suite')
    expect(entryLines[0]).toContain('http://localhost:5173')
    expect(entryLines[0]).not.toContain('npm run build')
    expect(entryLines[0]).not.toContain('up 12 min')
    expect(entryLines[0]).not.toContain('pid 4242')

    // Without a label, a multi-line command flattens to one truncated line.
    const unlabeled = runningNote([{ ...entry, label: undefined }], viewer, sources, now).split('\n').slice(1)
    expect(unlabeled).toHaveLength(1)
    expect(unlabeled[0]).not.toContain('\n')

    const list = runningListText([entry], viewer, sources, now)
    expect(list).toContain('up 12 min')
    expect(list).toContain('pid 4242')
  })
})
