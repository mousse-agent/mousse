import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensurePrivateDirectory } from '../data/privateAcl'
import { killProcessTree } from '../execution/processTree'
import { maskCommandOutput, type SecretMasker } from './secretMasking'
import { botSecretEnv } from './botSecretCommand'
import { heldStartFailure, mousseHeldSpawn } from '../bots/sandbox/mousseRunner'
import type { BotSandboxPolicy, BotSandboxUnavailable } from '../../shared/bots/personal/sandbox'

/** The most output a command keeps before masking; past it the end is cut. */
export const SECRET_RUN_MAX_OUTPUT = 256 * 1024
export const SECRET_RUN_DEFAULT_TIMEOUT_MS = 2 * 60 * 1000
export const SECRET_RUN_MAX_TIMEOUT_MS = 10 * 60 * 1000

export interface SecretForCommand {
  name: string
  value: string
  /** `env`: the variable NAME holds the value. `file`: a private file holds it and NAME_FILE holds the file's path. */
  as: 'env' | 'file'
}

export interface SecretRunResult {
  exitCode: number | null
  /** Already masked: no form of a given secret is in it. */
  output: string
  timedOut: boolean
  stopped: boolean
  truncated: boolean
  /**
   * A bot's held command whose sandbox failed to start, before the command ran (`heldStartFailure`): why. Not the
   * command's failure; the caller reports it to the sandbox (`BotCommandSandbox.startFailed`).
   */
  sandboxFailed?: BotSandboxUnavailable
}

/**
 * Whether a held secret command's sandbox failed to start, read from its output already masked (`maskCommandOutput`),
 * so what the failure keeps (`detail`, shown on the owner's card) never holds a secret.
 */
export function secretSandboxFailure(input: { platform: NodeJS.Platform; code: number | null; maskedOutput: string; spawnError?: string }): BotSandboxUnavailable | undefined {
  return heldStartFailure({ platform: input.platform, code: input.code, output: input.maskedOutput.slice(0, 2_000), provider: 'Mousse', ...(input.spawnError ? { spawnError: input.spawnError } : {}) })
}

/** A bot's secret command: its sandbox policy (open or held), its folders and its scratch (`runWithSecrets`). */
export interface BotSecretContain {
  scratch: string
  /** Its folders (the bot's own): writable, and read-only. The private folder of its secret files is added read-only. */
  folders: { writable: readonly string[]; readOnly: readonly string[] }
  /** What its commands run with now, for Mousse's runner: held in the sandbox, or open like the owner's own. */
  sandbox: Extract<BotSandboxPolicy, { kind: 'open' | 'held' }>
  /** The bot's own sandbox network to join (`BotCommandSandbox.localNetwork`); absent: one of its own. */
  local?: { enter: readonly string[] }
}

/**
 * Runs one shell command with secrets in its environment or in private files, and returns its output masked. The
 * files live in a folder only this account can open, under the profile's secret folder, and are deleted when the
 * command ends whatever the outcome. The value never reaches the command line, so other processes cannot read it there.
 *
 * `contain`: a personal bot's command (`botSecretCommand.ts`). It never gets the service's environment: only the bot's
 * locked command environment plus the named secrets. Held: in Mousse's sandbox (`mousseHeldSpawn`), with only the bot's
 * folders besides the system's and the network as its owner set it; a sandbox that fails to start runs nothing and
 * says why (`sandboxFailed`). Open: in a shell from its files folder, in a process group of its own, as the owner's own
 * commands run. Without it (a thread's agent), the command runs as before.
 */
export async function runWithSecrets(input: {
  command: string
  cwd: string
  secrets: SecretForCommand[]
  mask: SecretMasker
  /** Where private files go: a folder under the profile's secret folder. */
  scratchRoot: string
  timeoutMs?: number
  signal?: AbortSignal
  baseEnv?: NodeJS.ProcessEnv
  contain?: BotSecretContain
  /** Test seam (default `process.platform`). */
  platform?: NodeJS.Platform
}): Promise<SecretRunResult> {
  const platform = input.platform ?? process.platform
  const held = input.contain?.sandbox.kind === 'held' ? input.contain.sandbox : undefined
  const env: NodeJS.ProcessEnv = input.contain ? botSecretEnv(input.baseEnv ?? process.env, input.contain.scratch) : { ...(input.baseEnv ?? process.env) }
  let folder: string | undefined
  if (input.secrets.some((secret) => secret.as === 'file')) {
    ensurePrivateDirectory(input.scratchRoot)
    folder = mkdtempSync(join(input.scratchRoot, 'run-'))
  }
  try {
    for (const secret of input.secrets) {
      if (secret.as === 'env') {
        env[secret.name] = secret.value
      } else {
        const path = join(folder!, secret.name)
        writeFileSync(path, secret.value, { mode: 0o600, flag: 'wx' })
        env[`${secret.name}_FILE`] = path
      }
    }
    const longestForm = Math.max(0, ...input.secrets.map((secret) => secret.value.length * 3))
    return await new Promise<SecretRunResult>((resolve) => {
      const windows = platform === 'win32'
      let child: ReturnType<typeof spawn>
      try {
        // A bot's held command: in Mousse's sandbox, with its folders and the private folder of its secret files only.
        // Otherwise (a thread's agent, or a bot's open command) a shell: on POSIX in a process group of its own.
        if (held) {
          const contain = input.contain!
          const wrapped = mousseHeldSpawn(held, input.command, { cwd: input.cwd, writable: contain.folders.writable, readOnly: [...contain.folders.readOnly, ...(folder ? [folder] : [])], toolHome: contain.scratch, ...(contain.local ? { local: contain.local } : {}) }, platform, input.baseEnv ?? process.env)
          // eslint-disable-next-line mousse/no-console-window -- the sandbox runs on Linux and macOS only.
          child = spawn(wrapped.program, wrapped.args, { cwd: input.cwd, env, detached: true })
        } else {
          child = windows
            ? spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${input.command}"`], { cwd: input.cwd, env, windowsVerbatimArguments: true, windowsHide: true })
            // eslint-disable-next-line mousse/no-console-window -- POSIX only: Windows takes the branch above.
            : spawn('/bin/sh', ['-c', input.command], { cwd: input.cwd, env, detached: true })
        }
      } catch (error) {
        // Node's refusal quotes the environment it was given: only its code is kept.
        const code = (error as NodeJS.ErrnoException)?.code
        const sandboxFailed = held ? heldStartFailure({ platform, code: null, output: '', provider: 'Mousse', spawnError: code ?? 'unknown' }) : undefined
        resolve({ exitCode: null, output: `The command could not start${code ? ` (${code})` : ''}.`, timedOut: false, stopped: false, truncated: false, ...(sandboxFailed ? { sandboxFailed } : {}) })
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      let truncated = false
      let timedOut = false
      let stopped = false
      let settled = false
      const keep = (chunk: Buffer): void => {
        if (size >= SECRET_RUN_MAX_OUTPUT) {
          truncated = true
          return
        }
        const room = SECRET_RUN_MAX_OUTPUT - size
        const part = chunk.length > room ? chunk.subarray(0, room) : chunk
        if (part.length < chunk.length) truncated = true
        chunks.push(part)
        size += part.length
      }
      child.stdout?.on('data', keep)
      child.stderr?.on('data', keep)
      const kill = (): void => {
        if (child.pid) killProcessTree(child.pid)
        else child.kill('SIGKILL')
      }
      const timer = setTimeout(() => {
        timedOut = true
        kill()
      }, Math.min(Math.max(input.timeoutMs ?? SECRET_RUN_DEFAULT_TIMEOUT_MS, 1_000), SECRET_RUN_MAX_TIMEOUT_MS))
      const onAbort = (): void => {
        stopped = true
        kill()
      }
      if (input.signal?.aborted) onAbort()
      else input.signal?.addEventListener('abort', onAbort, { once: true })
      const finish = (exitCode: number | null, extra?: string, spawnError?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        input.signal?.removeEventListener('abort', onAbort)
        // Masked before anything reads it: the sandbox's failure keeps what it printed, for the owner's card.
        let output = maskCommandOutput(Buffer.concat(chunks).toString('utf8'), input.mask)
        const sandboxFailed = held && !timedOut && !stopped ? secretSandboxFailure({ platform, code: exitCode, maskedOutput: output, ...(spawnError ? { spawnError } : {}) }) : undefined
        // A cut can leave the start of a secret at the very end, too short to match: drop as much as the longest form.
        if (truncated) output = `${output.slice(0, Math.max(0, output.length - longestForm))}\n...[output cut]`
        if (extra) output = `${output}${output ? '\n' : ''}${extra}`
        resolve({ exitCode, output, timedOut, stopped, truncated, ...(sandboxFailed ? { sandboxFailed } : {}) })
      }
      // Only the error's code: its message can quote what the command was started with.
      child.on('error', (error) => {
        const code = (error as NodeJS.ErrnoException).code
        finish(null, `The command could not run${code ? ` (${code})` : ''}.`, code ?? 'unknown')
      })
      child.on('close', (code) => finish(code))
    })
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true })
  }
}
