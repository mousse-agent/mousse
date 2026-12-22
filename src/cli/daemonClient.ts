import { NET_LOCAL_CAPABILITY } from '../shared/net/local'
/**
 * CLI connection to the authoritative MMS daemon via LocalMmsClient.
 * Starts the daemon when none answers; never takes the home itself.
 */

import { spawn, type ChildProcess } from 'child_process'
import { fileURLToPath } from 'url'
import { existsSync } from 'fs'
import { join } from 'path'
import { isProtocolVersionMismatch, LocalMmsClient } from '../mms/protocol/client'
import { MMS_PROTOCOL_VERSION } from '../mms/protocol/types'
import { PROFILES_V1_CAPABILITY } from '../shared/profiles/types'
import { WORKFLOW_RUN_CAPABILITY } from '../shared/workflowRunPlatform'
import { WORKFLOW_DEFINITIONS_CAPABILITY } from '../shared/workflowPlatform'
import { resolveDaemonHostInvocation } from './daemonHost'
import {
  OWNER_BUSY_EXIT_CODE,
  pollUntilServiceReady,
  SERVICE_POLL_INTERVAL_MS,
  SERVICE_START_TIMEOUT_MS
} from './mmsRuntime'
import { canonicalizeHome, formatOwnerBusyMessage, readOwnerRecord, readyService } from '../mms/ownership/MmsOwnerLease'
import { resolveMousseHome } from './paths'

export interface DaemonClientOptions {
  homeDir?: string
  /** When true, do not spawn a daemon if missing. */
  disableAutoStart?: boolean
  requestTimeoutMs?: number
}

export interface DaemonClient {
  homeDir: string
  client: LocalMmsClient
  request: <T = unknown>(method: string, params?: unknown) => Promise<T>
  close: () => Promise<void>
}

/**
 * What the CLI says when the running service speaks another protocol version (an older or newer
 * Mousse): the same recovery as the app's, stop the service and run again.
 */
export function protocolMismatchText(homeDir: string): string {
  return `The running Mousse service uses another protocol version than this command (${MMS_PROTOCOL_VERSION}). Let active tasks finish, then run mousse-cli service stop --home ${JSON.stringify(homeDir)} (or, from a source checkout, node out/cli/index.js service stop --home ${JSON.stringify(homeDir)}), then run the command again. The service has not been stopped automatically.`
}

/** Connects; a service on another protocol version gets the recovery text instead of the raw refusal. */
export async function connectCliClient(client: LocalMmsClient, homeDir: string): Promise<void> {
  try {
    await client.connect()
  } catch (error) {
    if (isProtocolVersionMismatch(error)) throw new Error(protocolMismatchText(homeDir))
    throw error
  }
}

/**
 * Ensure daemon is ready and return an authenticated LocalMmsClient.
 * Fails clearly when none is ready in time.
 */
export async function connectDaemonClient(
  opts: DaemonClientOptions = {}
): Promise<DaemonClient> {
  const homeDir = canonicalizeHome(resolveMousseHome(opts.homeDir))
  process.env.MOUSSE_HOME = homeDir

  let service = await readyService(homeDir)
  if (!service) {
    if (opts.disableAutoStart) throw new Error('MMS daemon is not running')
    // Should another one hold the home, still starting, this one leaves and that one is waited for.
    const started = spawnDaemon(homeDir)
    service = await pollUntilServiceReady(homeDir, {
      timeoutMs: SERVICE_START_TIMEOUT_MS,
      intervalMs: SERVICE_POLL_INTERVAL_MS
    })
    if (!service && started.exitCode === OWNER_BUSY_EXIT_CODE) throw new Error(formatOwnerBusyMessage(readOwnerRecord(homeDir)))
    if (!service) throw new Error(`MMS daemon failed to become ready within ${SERVICE_START_TIMEOUT_MS}ms`)
  }

  const client = new LocalMmsClient({
    homeDir,
    ownerToken: service.token,
    endpoint: service.endpoint,
    clientType: 'cli',
    requestedCapabilities: [
      NET_LOCAL_CAPABILITY,
      PROFILES_V1_CAPABILITY,
      WORKFLOW_RUN_CAPABILITY,
      WORKFLOW_DEFINITIONS_CAPABILITY
    ],
    requestTimeoutMs: opts.requestTimeoutMs
  })
  await connectCliClient(client, homeDir)

  return {
    homeDir,
    client,
    request: (method, params) => client.request(method, params),
    close: () => client.close()
  }
}

function spawnDaemon(homeDir: string): ChildProcess {
  const candidates = [
    join(process.cwd(), 'out/cli/index.js'),
    join(__dirname, 'index.js'),
    join(__dirname, '../cli/index.js')
  ]
  let scriptPath: string | undefined
  for (const c of candidates) {
    if (existsSync(c)) {
      scriptPath = c
      break
    }
  }
  const host = resolveDaemonHostInvocation(
    scriptPath ??
      (typeof import.meta.url === 'string' ? fileURLToPath(import.meta.url) : undefined)
  )
  const child = spawn(
    host.command,
    [...host.argsPrefix, 'service', 'run', '--home', homeDir],
    {
      // eslint-disable-next-line mousse/no-console-window -- The daemon outlives the CLI. Its host is Electron as Node, a GUI program with no console that starts plain spawns hidden.
      detached: true,
      stdio: 'ignore',
      env: { ...host.env, MOUSSE_HOME: homeDir },
      windowsHide: true
    }
  )
  child.unref()
  return child
}
