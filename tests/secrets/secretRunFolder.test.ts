/**
 * Where `secret_run` runs: a thread with no project runs it in the folder its agent works in (the runtime's own folder for
 * the thread, `AppToolHost.commandFolderFor`), as its own shell commands run; a thread in a project, in its project
 * folder; a personal bot, in its files folder. Before, a thread with no project was always refused.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { secretTools } from '../../src/mms/run/mcp/appTools/secrets'
import type { AppToolHost } from '../../src/mms/run/mcp/appTools/host'
import type { AppToolTurn, ToolCallContext } from '../../src/mms/run/mcp/appTools/types'
import { SecretRequests } from '../../src/mms/secrets/SecretRequests'
import { SecretVault } from '../../src/mms/secrets/SecretVault'
import { createSecretToolHost } from '../../src/mms/secrets/secretToolHost'

const VALUE = 'tok-value-for-the-folder-test'
const WINDOWS = process.platform === 'win32'
// Writes the secret into a file where the command ran: the folder and the variable are both checked.
const COMMAND = WINDOWS ? 'echo %API_TOKEN%> where.txt' : 'printf "%s" "$API_TOKEN" > where.txt'

describe('secret_run runs in the folder the thread works in', () => {
  let base: string
  let own: string
  let project: string
  let files: string
  let vault: SecretVault
  let requests: SecretRequests

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-secret-folder-')))
    own = join(base, 'own'); project = join(base, 'project'); files = join(base, 'files')
    for (const folder of [own, project, files, join(base, 'scratch', 'tmp')]) mkdirSync(folder, { recursive: true })
    vault = new SecretVault({ profileRoot: join(base, 'profile'), threadAlive: () => true })
    requests = new SecretRequests(vault)
    vault.store('API_TOKEN', VALUE, { keep: 'thread', threadId: 't' })
  })

  afterEach(() => {
    requests.dispose()
    rmSync(base, { recursive: true, force: true })
  })

  const setup = (turnPatch: Partial<AppToolTurn>) => {
    const secrets = createSecretToolHost({ vault, requests, scratchRoot: join(base, 'profile', 'secrets', 'run'), baseEnv: process.env })
    const commandFolderFor = vi.fn((threadId: string, runId: string) => (threadId === 't' && runId === 'r' ? own : undefined))
    const [, run] = secretTools({ secrets: () => secrets, botHomeOf: () => 't', commandFolderFor } as unknown as AppToolHost)
    const turn = { threadId: 't', runId: 'r', subagent: false, modeFacts: { readOnly: false, agent: true, build: false }, ...turnPatch } as AppToolTurn
    const call = () => run!.handler({ command: COMMAND, secrets: [{ name: 'API_TOKEN' }] }, {
      caller: { threadId: 't', runId: 'r', provider: 'pi', accessLevel: 'manage' },
      turn,
      toolCallId: 'c',
      signal: new AbortController().signal,
      transport: 'mcp'
    } as ToolCallContext)
    return { run: run!, turn, call }
  }

  const wrote = (folder: string): string => readFileSync(join(folder, 'where.txt'), 'utf8').trim()

  it('a thread with no project: in its agent\'s own folder, with the secret set', async () => {
    const { run, turn, call } = setup({})
    expect(run.offered!(turn)).toBe(true)
    expect(run.available!(turn)).toBe(true)
    const result = await call()
    expect(result.isError).toBeUndefined()
    expect(wrote(own)).toBe(VALUE)
  })

  it('a thread in a project: in its project folder, as before', async () => {
    const { call } = setup({ projectPath: project })
    expect((await call()).isError).toBeUndefined()
    expect(wrote(project)).toBe(VALUE)
    expect(existsSync(join(own, 'where.txt'))).toBe(false)
  })

  it('a personal bot: in its files folder, as before', async () => {
    const policy = { kind: 'open', revision: 1 } as const
    const { call } = setup({
      bot: { appTools: new Set(['secret_run']), workspace: { roots: [], access: 'write', writeRoots: [], scratch: join(base, 'scratch'), files }, check: () => ({ ok: true }), sandbox: { policy, computer: 'Studio', runner: async () => policy, startFailed: () => {}, runnerFailed: () => {} } }
    } as unknown as Partial<AppToolTurn>)
    expect((await call()).isError).toBeUndefined()
    expect(existsSync(join(files, 'where.txt'))).toBe(true)
    expect(existsSync(join(own, 'where.txt'))).toBe(false)
  })

  it('a thread with no project and no working folder yet: refused in plain words', async () => {
    const { run, turn } = setup({ threadId: 'other' })
    expect(run.offered!(turn)).toBe(false)
    expect(run.available!(turn)).toMatch(/no folder to run in/)
  })
})
