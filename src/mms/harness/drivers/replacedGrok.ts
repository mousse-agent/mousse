import { harnessAppError } from '../../../shared/harness/types'
import { GENERIC_ACP_CAPS } from '../acp/presets/generic'
import { ACP_BASE_CAPABILITIES } from '../acp/capabilities'
import { decodeInstanceConfig, type DriverRuntime, type HarnessDriver } from '../driver'
import { GROK_BUILD_LABEL } from './cursor'
import { threadWorkspaceFolder } from '../threadWorkspace'

/**
 * A saved Grok CLI entry (`grok`). Grok ran over ACP until Grok Build (the `cursor` kind, on its SDK) replaced it, and
 * Mousse no longer runs it. The entry reads as turned off and cannot be turned on (`REPLACED_DRIVER_KINDS`); it keeps
 * its record, its home and its stored sign-in, and its chats stay readable. Nothing here starts a process, reads its
 * sign-in or lists models. To keep chatting, a chat picks Grok Build or another provider: the next turn starts a new
 * session there with the conversation handed over, never a Grok session.
 */

export const GROK_CLI_LABEL = 'Grok CLI'

/** What the entry says, on its card and when a turn names it. */
export function replacedGrokMessage(name: string = GROK_CLI_LABEL): string {
  return `${name} no longer runs in Mousse: ${GROK_BUILD_LABEL} replaced it. Choose ${GROK_BUILD_LABEL} or another model to keep chatting. Your chats stay.`
}

export function replacedGrokDriver(): HarnessDriver {
  return {
    kind: 'grok',
    label: GROK_CLI_LABEL,
    binaryNames: [],
    multiInstance: true,
    // As it was stored: the home it named (and the sign-in in it) is the same folder, never touched.
    privateHome: true,
    canInstall: false,
    customModels: false,
    replacedBy: GROK_BUILD_LABEL,
    decodeConfig: (raw) => decodeInstanceConfig(raw, { privateHome: true }),
    // What its ACP runtime kept for threads with no project, which nothing runs in any more.
    standaloneWorkspaces: ({ stateDir }, threadId) => [threadWorkspaceFolder(stateDir, threadId)],
    versionArgs: () => null,
    caps: () => GENERIC_ACP_CAPS,
    create: (context) => replacedRuntime(context.config.displayName ?? GROK_CLI_LABEL)
  }
}

function replacedRuntime(name: string): DriverRuntime {
  const refuse = (): never => {
    throw harnessAppError({ code: 'unsupported', message: replacedGrokMessage(name) })
  }
  return {
    adapter: {
      driver: 'grok',
      capabilities: ACP_BASE_CAPABILITIES,
      configured: () => false,
      startTurn: async () => refuse(),
      interrupt: async () => 'not_active'
    },
    configured: () => false,
    models: () => [],
    auth: async () => ({ state: 'unknown', message: replacedGrokMessage(name) }),
    stop: () => undefined
  }
}
