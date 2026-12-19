import type { Tool } from '@earendil-works/pi-ai'
import { Type } from 'typebox'
import { runProjectGitTool } from '../../../git/scopedRead'
import type { AgentRuntimePolicy } from '../../../../shared/agents/execution'
import { parseQualifiedId } from '../../../../shared/threadRef'
import type { GitStatusSnapshot } from '../../../../shared/types'
import { RemoteThreadRefusal } from '../../../orchestrator/RemoteLaunchedThreads'
import type { AppToolHost } from './host'
import { remoteRefusal } from './refusal'
import { checkedInHandler, disabledInSettings, plainSchema, truncateForDisplay, type AppToolTurn, type Availability, type MousseTool, type ToolCallContext, type ToolOutcome } from './types'


/** The pi-ai definitions of the project git tools, as the pi loop has always sent them. */
export function projectGitToolDefinitions(): Tool[] {
  return [
    {
      name: 'git_status',
      description: 'Get git status for the project repository.',
      parameters: Type.Object({})
    },
    {
      name: 'git_diff',
      description: 'Get a git diff for one file.',
      parameters: Type.Object({
        path: Type.String({ description: 'Relative file path.' }),
        staged: Type.Optional(Type.Boolean({ description: 'Whether to diff staged changes.' }))
      })
    }
  ]
}

export { runProjectGitTool, type ProjectGitScope } from '../../../git/scopedRead'

/**
 * A personal bot's `git_status` or `git_diff`: on the thread or project it names (the registry already held a thread to
 * what the bot may reach; it reaches every project). Read as from a folder the bot does not own: Git metadata there is
 * not trusted, and nothing outside the folder is read or shown.
 */
async function botGit(host: AppToolHost, name: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome> {
  const threadId = typeof args.threadId === 'string' && args.threadId.trim() ? args.threadId : undefined
  const projectId = typeof args.projectId === 'string' && args.projectId.trim() ? args.projectId : undefined
  if (Boolean(threadId) === Boolean(projectId)) return { text: 'Name exactly one of threadId (one of your owner\'s threads) and projectId (one of their projects).', isError: true }
  // A thread on another computer (a qualified id): read there, as for any agent here.
  if (threadId && onOtherComputer(host, threadId)) {
    const remote = await remoteGit(host, name, threadId.trim(), args, ctx)
    if (remote) return remote
  }
  const folder = host.gitFolderOf?.(threadId ? { threadId } : { projectId: projectId! })
  if (!folder) return { text: threadId ? `Thread ${threadId} has no folder to read.` : `There is no project ${projectId}.`, isError: true }
  const { threadId: _thread, projectId: _project, ...rest } = args
  return runProjectGitTool(name, rest, { projectPath: folder, roots: [folder], writable: true })
}

/** The listing's `threadId`: a thread on another computer, whose checkout the tool reads there. */
const REMOTE_THREAD = {
  type: 'string',
  description: "Optional: a thread on another of the user's computers (its qualified id, <computer>:<thread>, from thread_list or thread_create). Reads that thread's checkout there. Omit it for this project."
} as const

/** Whether `threadId` is a qualified id of another computer (one qualified with this computer names a thread here). */
function onOtherComputer(host: AppToolHost, threadId: unknown): boolean {
  const ref = typeof threadId === 'string' ? parseQualifiedId(threadId.trim()) : null
  return Boolean(ref && ref.node !== host.remoteThreads?.self?.())
}

/**
 * The changes of a status there as the local tool names them: relative to the thread's folder, which is what `git_diff`
 * takes, and only those inside it. A rename whose source is outside shows as an added file, without its source. An
 * older computer does not say where the folder sits: its paths stay relative to the repository's top.
 */
function folderChanges(status: GitStatusSnapshot): Array<Record<string, unknown>> {
  const changes = status.changes ?? []
  const folder = status.folder
  if (folder === undefined || folder === '') return changes.map((change) => ({ path: change.path, status: change.status, staged: change.staged, ...(change.originalPath ? { originalPath: change.originalPath } : {}) }))
  const inside = (path: string): string | null => (path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : null)
  return changes.flatMap((change) => {
    const path = inside(change.path)
    if (path === null) return []
    const from = change.originalPath === undefined ? undefined : inside(change.originalPath)
    if (from === null) return [{ path, status: 'added', staged: change.staged }]
    return [{ path, status: change.status, staged: change.staged, ...(from ? { originalPath: from } : {}) }]
  })
}

/** What `git_status` on a thread there returns: the local tool's fields, with the branch's upstream state beside them. */
function remoteStatusView(status: GitStatusSnapshot, target: { threadId: string; computer: string }): Record<string, unknown> {
  return {
    threadId: target.threadId,
    computer: target.computer,
    isRepo: status.isRepo,
    ...(status.missing ? { missing: true } : {}),
    branch: status.branch,
    ...(status.upstream !== undefined ? { upstream: status.upstream } : {}),
    ahead: status.ahead,
    behind: status.behind,
    ...(status.inProgress ? { inProgress: status.inProgress } : {}),
    changes: folderChanges(status)
  }
}

/**
 * `git_status` or `git_diff` with `threadId`: the Git panel's reads of that thread's checkout on its computer, routed
 * there as the panel's are, so that computer applies the same device access and folder rules. Only `reach` decides
 * which thread may be named (a private caller never reaches another computer). A definition's reads stay in its roots.
 * Undefined: the caller's own thread (by its plain or qualified id), read here as without `threadId`.
 */
async function remoteGit(host: AppToolHost, name: string, threadId: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<ToolOutcome | undefined> {
  const remote = host.remoteThreads
  const self = remote?.self?.()
  const ref = parseQualifiedId(threadId)
  if (threadId === ctx.caller.threadId || (ref && self && ref.node === self && ref.id === ctx.caller.threadId)) return undefined
  if (!ref || (self && ref.node === self))
    return { text: `${name} with threadId reads a thread on another computer (its qualified id, <computer>:<thread>). Omit threadId to read this project.`, isError: true }
  if (ctx.turn.definition) return { text: `${name} reads only in this agent's own folders, so it cannot read a thread on another computer.`, isError: true }
  if (!remote?.gitStatus || !remote.gitDiff)
    return remoteRefusal('remote_unavailable', 'Threads on other computers need Mousse to be connected to your other computers (Settings → Devices).')
  const path = typeof args.path === 'string' ? args.path : ''
  if (name === 'git_diff' && !path.trim()) return { text: 'A file path is required.', isError: true }
  const reach = remote.reach(ctx.caller.threadId, threadId)
  if (!reach.ok) return remoteRefusal(reach.code, reach.message, reach.computer ? { computer: reach.computer } : {})
  try {
    if (name === 'git_status') return { text: JSON.stringify(remoteStatusView(await remote.gitStatus(reach), reach), null, 2) }
    return { text: (await remote.gitDiff(reach, path, args.staged === true)) || '(no diff)' }
  } catch (error) {
    if (error instanceof RemoteThreadRefusal) return remoteRefusal(error.code, error.message, error.computer ? { computer: error.computer } : {})
    // That computer's own refusal (a path outside its checkout, a folder that is gone): its words.
    return { text: error instanceof Error ? error.message : String(error), isError: true }
  }
}

/**
 * Whether a definition's agent can write in its roots (its workspace, or scripts): then Git
 * metadata there may be its own, and the git tools do not trust it.
 */
export function definitionWritesRoots(policy: Pick<AgentRuntimePolicy, 'workspace' | 'script'>): boolean {
  return policy.workspace.mode !== 'read_only' || policy.script.enabled
}

/**
 * Where the git tools may run: in a project, on a Build turn or a definition's turn (its grants decide). A personal bot's
 * turn has no project of its own: it names one of its owner's threads or projects, and holds the tools with "use your
 * threads" (the registry checks its grant and what it may reach).
 */
function availability(name: string, turn: AppToolTurn): Availability {
  if (!turn.settingsEnabled(name)) return disabledInSettings(name)
  if (turn.bot) return true
  if (!turn.projectPath) return 'No project root selected for project tools.'
  if (!turn.modeFacts.build && !turn.definition && !turn.trusted) return `Tool "${name}" is available in Build mode and to agents granted it.`
  return true
}

/** What a personal bot names: a thread of its owner's (its checkout) or a project (its folder). */
const BOT_TARGET = {
  threadId: { type: 'string', description: 'One of your owner\'s threads (thread_list): its worktree, else its project folder. A thread on another of their computers (its qualified id, <computer>:<thread>) is read there.' },
  projectId: { type: 'string', description: 'Or one of your owner\'s projects (thread_list\'s projects): its folder.' }
} as const

/** The bot's listing of each git tool: the same tool on a thread or project it names, read-only. */
const BOT_GIT: Record<string, { description: string; properties: Record<string, unknown>; required?: string[] }> = {
  git_status: {
    description: 'Get the Git status of one of your owner\'s threads (its worktree, else its project folder) or projects. Name exactly one of threadId and projectId. It only reads.',
    properties: { ...BOT_TARGET }
  },
  git_diff: {
    description: 'Get the Git diff of one file in one of your owner\'s threads (its worktree, else its project folder) or projects. Name exactly one of threadId and projectId. It only reads.',
    properties: { ...BOT_TARGET, path: { type: 'string', description: 'Relative file path.' }, staged: { type: 'boolean', description: 'Whether to diff staged changes.' } },
    required: ['path']
  }
}

/**
 * `git_status` and `git_diff` as app tools (PR 4 §6), so a definition granted them keeps them over
 * the Mousse MCP server on a runtime with its own loop. A definition's grants decide each call (the
 * registry's definition gate); other turns may use them in Build mode, as in the pi loop. Registered
 * only where the host reads the repository (the MCP server's host): the pi loop runs its own copies.
 */
export function projectGitTools(host: AppToolHost): MousseTool[] {
  if (!host.projectGit) return []
  return projectGitToolDefinitions().map((tool): MousseTool => ({
    name: tool.name,
    description: tool.description,
    botDescription: BOT_GIT[tool.name]?.description,
    botInputSchema: BOT_GIT[tool.name] ? { type: 'object', properties: BOT_GIT[tool.name]!.properties, ...(BOT_GIT[tool.name]!.required ? { required: BOT_GIT[tool.name]!.required } : {}) } : undefined,
    inputSchema: plainSchema(tool, { threadId: REMOTE_THREAD }),
    definition: () => tool,
    access: 'reads',
    class: 'read',
    // A thread on another computer is the handler's to check (`RemoteThreadsHost.reach`), as for the thread tools; any
    // other thread a personal bot names is held to its reach first.
    target: (args) => (onOtherComputer(host, args.threadId) ? undefined : { threadId: args.threadId as string | undefined }),
    authorize: checkedInHandler("threadId: a thread on another computer, which only RemoteThreadsHost.reach decides (remoteGit); the caller's own thread reads here and any other thread here is refused. A personal bot's threadId: the registry's bot reach"),
    available: (turn) => availability(tool.name, turn),
    describe: () => `Tool ${tool.name}`,
    handler: async (args, ctx): Promise<ToolOutcome> => {
      if (ctx.turn.bot) return botGit(host, tool.name, args, ctx)
      const { threadId: named, ...local } = args
      if (typeof named === 'string' && named.trim()) {
        const remote = await remoteGit(host, tool.name, named.trim(), args, ctx)
        if (remote) return remote
      }
      args = local
      const projectPath = ctx.turn.projectPath
      if (!projectPath) return { text: 'No project root selected for project tools.', isError: true }
      const event = { kind: 'build_tool_call' as const, title: `Tool ${tool.name}`, summary: 'Called a local project tool.', details: [`Tool: ${tool.name}`] }
      ctx.timeline?.emit(event, 'start')
      // A definition's reads stay in its roots (the gate holds the project path inside them); any
      // other turn's stay in the project.
      const definition = ctx.turn.definition?.policy
      const roots = definition ? definition.workspace.canonicalRoots : [projectPath]
      const result = await runProjectGitTool(tool.name, args, { projectPath, roots, writable: definition ? definitionWritesRoots(definition) : false })
      ctx.timeline?.emit({ ...event, kind: 'build_tool_result', summary: result.isError ? 'The tool returned an error.' : 'The tool returned successfully.', response: truncateForDisplay(result.text) }, 'complete')
      return result
    }
  }))
}
