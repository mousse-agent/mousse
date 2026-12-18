import { describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { prepareBrowserCommand, executeBrowserCommand } from '../src/cli/commands/browser'
import { BROWSER_HELP } from '../src/cli/help'
import type { ParsedArgs } from '../src/cli/parseArgs'
import {
  BROWSER_SETUP_IN_APP_NOTE,
  type BrowserSetupStatus
} from '../src/shared/browser/setup'

function args(subcommand: string, positional: string[] = [], flags: Array<[string, string | boolean]> = [], globals: Partial<ParsedArgs['globals']> = {}): ParsedArgs {
  return {
    globals: {
      homeDir: '',
      mode: 'json',
      print: false,
      continueSession: false,
      version: false,
      help: false,
      ...globals
    },
    command: 'browser',
    subcommand,
    positional,
    flags: new Map(flags),
    raw: []
  }
}

const idle: BrowserSetupStatus = {
  availability: 'setup-required',
  message: 'No managed Chrome version is active.',
  channel: 'Stable',
  platform: { id: 'linux64', supported: true },
  canInstall: true,
  activeManagedSessions: 0,
  admittedLaunches: 0,
  inAppNote: BROWSER_SETUP_IN_APP_NOTE
}

describe('browser CLI argument validation', () => {
  it('validates commands and rejects installer bypass flags before any transport', () => {
    expect(prepareBrowserCommand(args('status'))).toEqual({ command: 'status', wait: false })
    expect(prepareBrowserCommand(args('install'))).toEqual({ command: 'install', wait: true })
    expect(prepareBrowserCommand(args('install', [], [['no-wait', true]]))).toEqual({ command: 'install', wait: false })
    const id = randomUUID()
    expect(prepareBrowserCommand(args('cancel', [id]))).toEqual({ command: 'cancel', operationId: id, wait: false })
    expect(() => prepareBrowserCommand(args('install', [], [['channel', 'Beta']]))).toThrow(/--channel/)
    expect(() => prepareBrowserCommand(args('install', [], [['url', 'https://example.invalid']]))).toThrow(/--url/)
    expect(() => prepareBrowserCommand(args('install', [], [['path', 'C:\\\\chrome']]))).toThrow(/--path/)
    expect(() => prepareBrowserCommand(args('install', [], [['hash', 'abc']]))).toThrow(/--hash/)
    expect(() => prepareBrowserCommand(args('cancel', ['not-a-uuid']))).toThrow(/UUID/)
    expect(() => prepareBrowserCommand(args('cancel'))).toThrow(/exactly one operation id/)
    expect(() => prepareBrowserCommand(args('status', ['extra']))).toThrow(/positional/)
    expect(() => prepareBrowserCommand(args('download'))).toThrow(/Unknown browser command/)
    expect(() => prepareBrowserCommand(args('install', [], [], { provider: 'xai' }))).toThrow(/provider/)
    expect(BROWSER_HELP).toContain('mousse-cli browser status')
    expect(BROWSER_HELP).toContain('exact operation')
  })
})

describe('browser CLI transport', () => {
  it('does not cancel an install when the wait client disconnects', async () => {
    const operationId = randomUUID()
    const controller = new AbortController()
    const request = vi.fn(async (method: string) => {
      if (method === 'browser.setup.install') {
        return {
          operationId,
          status: {
            ...idle,
            availability: 'installing',
            canInstall: false,
            operation: {
              id: operationId,
              state: 'running',
              startedAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              progress: { phase: 'downloading', receivedBytes: 1 }
            }
          }
        }
      }
      if (method === 'browser.setup.status') {
        controller.abort()
        return {
          ...idle,
          availability: 'installing',
          canInstall: false,
          operation: {
            id: operationId,
            state: 'running',
            startedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            progress: { phase: 'downloading', receivedBytes: 1 }
          }
        }
      }
      throw new Error('must not cancel on disconnect')
    })
    const code = await executeBrowserCommand(
      { command: 'install', wait: true },
      { request },
      { emit: () => undefined, signal: controller.signal, pollMs: 5 }
    )
    expect(code).toBe(130)
    expect(request.mock.calls.map((call) => call[0])).toEqual(['browser.setup.install', 'browser.setup.status'])
  })
})
