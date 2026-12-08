import type { ChatMode } from '../../shared/types'
import type { MmsProfileServices } from '../MmsProfileServices'
import { snapshotBrowserExecutionBinding, type BrowserExecutionBinding } from '../orchestrator/browser/binding'
import { BROWSER_AUTOMATION_TOOLS } from '../../shared/browser/automation'
import { browserToolCapability, browserToolReads } from '../orchestrator/browser/tools'
import { ExecutionPolicyService } from '../execution/ExecutionPolicyService'
import type { ExecutionSource } from '../../shared/execution/types'
import { BrowserTreeGrants, runEngineTreeFacts, type BrowserGrantRoot } from './browserTreeGrants'

export interface MainBrowserTurn {
  threadId: string
  turnId: string
  /** The run engine's run of the turn; without one only a person's turn is bound. */
  runId?: string
  source?: string
  /** A person sent the turn from another of the user's computers: it gets the managed browser, which they can watch. */
  fromAnotherComputer?: boolean
  mode: ChatMode
}

/** Each profile's grants, made on its first turn. */
const profileGrants = new WeakMap<MmsProfileServices, BrowserTreeGrants>()

function grantsOf(services: MmsProfileServices): BrowserTreeGrants {
  let grants = profileGrants.get(services)
  if (!grants) {
    const engine = (services as Partial<Pick<MmsProfileServices, 'runEngine'>>).runEngine
    grants = new BrowserTreeGrants(engine ? runEngineTreeFacts(engine) : undefined)
    profileGrants.set(services, grants)
  }
  return grants
}

/** The backend source of a tree: the in-app browser only for a tree rooted at the window, the managed one otherwise. */
function executionSourceOf(root: BrowserGrantRoot): ExecutionSource {
  if (root === 'gui' || root === 'schedule' || root === 'remote') return root
  // A command-line run, a person's send from another computer and an agent's message all drive the profile's managed
  // browser: only a person at this computer's window can see its in-app tab.
  return 'cli'
}

/**
 * Called once for an admitted turn, never a shared mutable LLM default. A turn is bound only inside a live tree the
 * owner's run rooted (`BrowserTreeGrants`): their run at the window or the command line, their send from their phone, a
 * scheduled run, or one of their agents' messages, and the subagents, result wakes and continuations it caused. A
 * webhook's run gets no browser, and nothing it causes does.
 */
export function mainBrowserBinding(services: MmsProfileServices, turn: MainBrowserTurn): BrowserExecutionBinding | undefined {
  const grant = grantsOf(services).admit(turn)
  if (!grant) return undefined
  const settings = services.settings.get().integrations.tools
  if (!settings.enabled) return undefined
  const thread = services.threads.getThread(turn.threadId)
  if (!thread || thread.archivedAt) return undefined
  const project = thread.projectId ? services.projects.getProject(thread.projectId) : undefined
  const descriptor = typeof turn.mode === 'string' ? services.modeRegistry.getModeSync(turn.mode, { projectPath: project?.path }) : undefined
  const workspace = (thread as { workspaceBinding?: { policy?: string; access?: string } }).workspaceBinding
  // A mode that denies edits or commands, and a read-only subagent, hold `browser.read` only: no tab of their
  // own, and no tool or argument that acts in a page.
  const readOnly = descriptor?.permission?.edit === 'deny' || descriptor?.permission?.bash === 'deny' ||
    (workspace?.policy === 'shared' && workspace.access === 'read-only')
  const tools = BROWSER_AUTOMATION_TOOLS.filter((tool) => settings.enabledTools.includes(tool) && (!readOnly || browserToolReads(tool)))
  if (!tools.length) return undefined
  const policy = new ExecutionPolicyService().snapshot(services.profileId, {
    allowedTools: tools,
    allowedCapabilities: [...new Set(tools.map(browserToolCapability))],
    allowedEffects: readOnly ? ['read'] : ['read', 'external'],
    // No count or time cap of its own: a turn uses the browser as long as it runs.
    maxArtifactBytes: 16 * 1024 * 1024
  })
  return snapshotBrowserExecutionBinding({
    mode: 'structured', vision: false, policy,
    execution: {
      profileId: services.profileId, threadId: thread.id, projectId: thread.projectId,
      turnId: turn.turnId, actor: { kind: 'main' },
      // The backend is the tree's: the in-app browser for a tree a person started at this computer's window, else the
      // managed one (a person on another computer watches and uses that one from there).
      source: executionSourceOf(grant.rootSource),
      policySnapshotId: policy.id, cancellationId: turn.turnId,
      browserGrant: { grantId: grant.id, rootThreadId: grant.rootThreadId, lease: !readOnly }
    }
  })
}
