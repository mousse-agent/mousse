import { describe, expect, it } from 'vitest'
import { packageFolder, parseRunningProcesses, releaseInstallFolder, sortHolders, type RunningProcess } from '../../src/mms/harness/installHolders'

/**
 * Issue #2264: before WinGet replaces Codex, nothing may run from its package folder. Mousse closes
 * helpers left behind and names everything else, Codex run inside Mousse included.
 */
const FOLDER = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Packages\\OpenAI.Codex_Microsoft.Winget.Source_8wekyb3d8bbwe'
const at = (name: string) => `${FOLDER}\\${name}`
const MOUSSE = 100

describe('the package folder an update replaces', () => {
  it.each([
    ['winget', at('codex.exe'), FOLDER],
    ['winget', 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links\\codex.exe', undefined],
    ['scoop', 'C:\\Users\\me\\scoop\\apps\\codex\\current\\codex.exe', 'C:\\Users\\me\\scoop\\apps\\codex'],
    ['scoop', 'C:\\Users\\me\\scoop\\shims\\codex.exe', undefined],
    // npm's folder holds every global package: another package's program must not block the update.
    ['npm', 'C:\\Users\\me\\AppData\\Roaming\\npm\\codex.cmd', undefined],
    ['standalone', 'C:\\Users\\me\\.codex\\bin\\codex.exe', undefined]
  ] as const)('%s at %s', (owner, path, folder) => {
    expect(packageFolder(owner, path)).toBe(folder)
  })
})

describe('who holds the package folder', () => {
  // Rows: Codex under Mousse (its terminal or another agent's shell), a left-behind helper, Codex in
  // the user's own terminal, and processes elsewhere.
  const listed: RunningProcess[] = [
    { pid: MOUSSE, ppid: 1, path: 'C:\\Program Files\\Mousse\\Mousse.exe' },
    // Codex typed in Mousse's terminal panel: someone's work, though below Mousse.
    { pid: 200, ppid: MOUSSE, path: at('codex.exe') },
    { pid: 201, ppid: 200, path: at('codex-code-mode-host.exe') },
    // A helper whose Codex was closed: its parent is gone.
    { pid: 300, ppid: 999, path: at('codex-code-mode-host.exe') },
    // Codex itself with its parent gone: a person may have started it, so it is not Mousse's to close.
    { pid: 301, ppid: 998, path: at('codex.exe') },
    // Codex in the user's terminal.
    { pid: 400, ppid: 1, path: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' },
    { pid: 401, ppid: 400, path: at('codex.exe') },
    { pid: 402, ppid: 401, path: at('codex-code-mode-host.exe') },
    // Elsewhere, or with no path Windows would give.
    { pid: 500, ppid: MOUSSE, path: 'C:\\Program Files\\nodejs\\node.exe' },
    { pid: 501, ppid: 1, path: '' },
    { pid: 502, ppid: 1, path: `${FOLDER}-other\\codex.exe` }
  ]

  it('closes only helpers left behind, and leaves every Codex with a live parent alone, inside Mousse too', () => {
    const sorted = sortHolders(listed, FOLDER, 'codex.exe', MOUSSE)
    expect(sorted.closable.map((holder) => holder.pid).sort()).toEqual([300])
    expect(sorted.outside.map((holder) => holder.pid).sort()).toEqual([200, 201, 301, 401, 402])
  })

  it('reads the process list PowerShell prints, paths with spaces included', () => {
    expect(parseRunningProcesses('4 0 \r\n200 100 C:\\Program Files\\Codex\\codex.exe\r\n')).toEqual([
      { pid: 4, ppid: 0, path: '' },
      { pid: 200, ppid: 100, path: 'C:\\Program Files\\Codex\\codex.exe' }
    ])
  })
})

describe('releasing the package folder before the update', () => {
  const mine: RunningProcess[] = [
    { pid: MOUSSE, ppid: 1, path: 'Mousse.exe' },
    { pid: 300, ppid: 999, path: at('codex-code-mode-host.exe') }
  ]

  it('closes a helper left behind, waits for it to go, then lets the update run', async () => {
    let running = mine
    const killed: number[] = []
    await releaseInstallFolder(FOLDER, 'codex.exe', 'Codex', {
      self: MOUSSE,
      list: async () => running,
      kill: async (pid) => {
        killed.push(pid)
        running = running.filter((entry) => entry.pid !== pid)
      },
      pollMs: 1
    })
    expect(killed).toEqual([300])
  })

  it('stops before the update and names what runs outside Mousse, closing nothing', async () => {
    const killed: number[] = []
    const outside = [...mine, { pid: 400, ppid: 1, path: 'pwsh.exe' }, { pid: 401, ppid: 400, path: at('codex.exe') }]
    await expect(releaseInstallFolder(FOLDER, 'codex.exe', 'Codex', { self: MOUSSE, list: async () => outside, kill: async (pid) => void killed.push(pid) }))
      .rejects.toThrow('Close Codex first: it is still running outside Mousse (codex.exe).')
    expect(killed).toEqual([])
  })

  it('names what it could not close once the wait is over', async () => {
    await expect(releaseInstallFolder(FOLDER, 'codex.exe', 'Codex', { self: MOUSSE, list: async () => mine, kill: async () => {}, settleMs: 20, pollMs: 1 }))
      .rejects.toThrow('Close Codex first: Mousse could not close codex-code-mode-host.exe.')
  })

  it('lets the update run when nothing holds the folder, or the process list cannot be read', async () => {
    await expect(releaseInstallFolder(FOLDER, 'codex.exe', 'Codex', { self: MOUSSE, list: async () => [mine[0]!] })).resolves.toBeUndefined()
    await expect(releaseInstallFolder(FOLDER, 'codex.exe', 'Codex', { self: MOUSSE, list: async () => undefined })).resolves.toBeUndefined()
  })
})
