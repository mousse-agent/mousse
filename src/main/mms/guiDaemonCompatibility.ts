import { isProtocolVersionMismatch, type LocalMmsClient } from '../../mms/protocol/client'
import { FILE_WORKSPACE_BINDING_CAPABILITY, MMS_PROTOCOL_VERSION, type ProtocolHelloOk } from '../../mms/protocol/types'
import { BOTS_PERSONAL_V2_METHODS } from '../../shared/bots/personal/methods'
import { AUTOMATIONS_METHODS } from '../../shared/automations'
import { isQualifiedId, parseQualifiedId } from '../../shared/threadRef'

/** APIs used by the current task shell. Add required APIs when the shell adopts them. */
export const GUI_REQUIRED_METHODS = [
  'profiles.bind', 'profiles.status', 'thread.snapshot', 'queue.list',
  // Hiding the pill depends on the daemon's recording state and settings guard.
  'meetings.active',
  'workspace.getStatus', 'workspace.restore', 'actions.list', 'actions.undoLatest', 'actions.redo',
  'actions.revertCode', 'actions.fork', 'actions.activateBranch', 'actions.getAffectedFiles',
  'actions.sweepRetention', 'actions.configureRetention', 'actions.pin',
  'review.files', 'review.file',
  'operations.get', 'operations.abort', 'operations.recover', 'publish.status', 'publish.start',
  'threads.focus',
  // Archive and Unarchive; a service from before archived threads were called archived lacks it.
  'threads.archive',
  'storage.policy', 'storage.configure', 'storage.reviewDismiss', 'storage.cleanup.plan', 'storage.cleanup.run', 'storage.cleanup.lastReport',
  'storage.usage',
  'subagents.list',
  // The composer's status row of a thread's background work; an older service lacks it.
  'threads.backgroundWork', 'threads.stopBackground',
  // Settings → Providers runs on the harness gateway; an older service lacks it.
  'providers.snapshots', 'providers.catalog.addOptions', 'providers.instances.add', 'providers.instances.setSecret',
  'providers.instances.remove', 'providers.instances.configure',
  'providers.instances.setEnabled', 'providers.instances.install', 'providers.instances.cancelInstall',
  'providers.instances.update', 'providers.instances.signIn', 'providers.instances.respondSignIn',
  'providers.instances.signOut', 'providers.instances.recheck', 'providers.instances.vendorSettings', 'providers.instances.setVendorSetting', 'providers.instances.modelRoute', 'providers.instances.setModelRoute', 'providers.instances.addPreview', 'providers.instances.refreshModels', 'providers.instances.refreshAllModels',
  'providers.instances.setModelPrefs', 'providers.instances.move', 'providers.instances.removeInstall',
  'providers.registry.search',
  'providers.local.detect', 'providers.local.connect', 'providers.local.setModel', 'providers.local.checkTools',
  // The Files panel and composer search through the daemon; an older service lacks it.
  'files.search',
  'files.grep',
  // The Files and Git panels look a thread's or project's folder up in the daemon; main reads no folder itself.
  'files.root', 'files.list', 'files.read', 'files.readAsset', 'files.writeDirect',
  'git.status', 'git.log', 'git.branches', 'git.diffStats', 'git.lastCommitMessage',
  // The Changes tab reads hunks, includes or leaves them out, reverts and restores, and undoes the last commit.
  'git.changes', 'git.include', 'git.undoLastCommit', 'git.revert', 'git.restoreReverted', 'git.revertedList',
  // The Bots section (Bot UI): personal bots, profile-bound; an older service lacks them.
  ...BOTS_PERSONAL_V2_METHODS,
  // The Automations page's one list; an older service lacks it.
  ...AUTOMATIONS_METHODS
] as const

/** The methods each connected service said it has (`capabilities`), for the ones this app uses only when there. */
const supported = new WeakMap<LocalMmsClient, ReadonlySet<string>>()

/**
 * Whether the service `client` is connected to has `method`: false for one from before it, or not checked yet. For a
 * method the app can do without (`git.heads`, which an older service lacks), so the app works with that service too.
 */
export function daemonSupports(client: LocalMmsClient, method: string): boolean {
  return supported.get(client)?.has(method) ?? false
}

function recoveryText(homeDir: string): string {
  return `The running Mousse service is incompatible with this app or its API support could not be verified. Let active tasks finish, then run mousse-cli service stop --home ${JSON.stringify(homeDir)} (or, from a source checkout, node out/cli/index.js service stop --home ${JSON.stringify(homeDir)}), then reopen Mousse. The service has not been stopped automatically.`
}

/**
 * Connects and checks the service: one that refuses this app's protocol version (an older or newer
 * service) gets the same recovery text as one that lacks an API.
 */
export async function connectGuiClient(client: LocalMmsClient, homeDir: string): Promise<ProtocolHelloOk> {
  let hello: ProtocolHelloOk
  try {
    hello = await client.connect()
  } catch (error) {
    if (isProtocolVersionMismatch(error)) throw new Error(`${recoveryText(homeDir)} The service uses another protocol version than this app (${MMS_PROTOCOL_VERSION}).`)
    throw error
  }
  await assertGuiDaemonCompatible(client, hello, homeDir)
  return hello
}

export async function assertGuiDaemonCompatible(client: LocalMmsClient, hello: ProtocolHelloOk, homeDir: string): Promise<void> {
  const recovery = recoveryText(homeDir)
  if (hello.protocolVersion !== MMS_PROTOCOL_VERSION) throw new Error(`${recovery} Incompatible protocol version ${hello.protocolVersion}.`)
  let result: { protocolVersion?: unknown; methods?: unknown }
  try { result = await client.request('capabilities') }
  catch { throw new Error(`${recovery} Could not verify the service's supported APIs.`) }
  if (!result || result.protocolVersion !== MMS_PROTOCOL_VERSION || !Array.isArray(result.methods) || !result.methods.every(method => typeof method === 'string')) {
    throw new Error(`${recovery} The service returned an invalid API capability description.`)
  }
  const methods = new Set(result.methods)
  supported.set(client, methods)
  const missing = GUI_REQUIRED_METHODS.filter(method => !methods.has(method))
  if (missing.length) throw new Error(`${recovery} Missing APIs: ${missing.join(', ')}.`)
}

function supportsFileWorkspaceBinding(hello: ProtocolHelloOk | null): boolean {
  return hello?.capabilities.includes(FILE_WORKSPACE_BINDING_CAPABILITY) === true
}

type EditorClient = Pick<LocalMmsClient, 'hello' | 'request'>

/**
 * A thread of another computer (a qualified id): that computer keeps its editor's reads and saves inside the thread's
 * folder itself, so the call names the thread and the file only. The binding to a folder of this computer
 * (`bindRoot`, `expectedRoot`, `files.writeDirect`) is for this computer's threads.
 */
function remoteThreadOf(params: Record<string, unknown>): string | undefined {
  return typeof params.threadId === 'string' && isQualifiedId(params.threadId) ? params.threadId : undefined
}

export async function readThreadEditorFile(client: EditorClient, params: Record<string, unknown>, expectedRoot?: string): Promise<{ content: string; canonicalPath?: string; workspaceRoot?: string }> {
  const remote = remoteThreadOf(params)
  if (remote) return { content: (await client.request<{ content: string }>('files.read', { threadId: remote, path: params.path })).content }
  const bindRoot = supportsFileWorkspaceBinding(client.hello)
  if (expectedRoot && !bindRoot) throw new Error('The workspace for this file could not be verified.')
  const file = await client.request<{ content: string; canonicalPath?: string; workspaceRoot?: string }>('files.read', {
    ...params, ...(bindRoot ? { bindRoot: true, expectedRoot } : {})
  })
  if (!bindRoot) return { content: file.content }
  if (!file.workspaceRoot) throw new Error('The workspace for this file could not be verified.')
  return file
}

/** The save to each other computer that runs or waits last: the next one to that computer starts after it. */
const savesByComputer = new Map<string, Promise<unknown>>()

/**
 * Runs `save` after every save to `node` asked before it. That computer writes one large save from this computer at a
 * time and refuses the next meanwhile (this computer's service sends a large file ahead of the call), so tabs saved
 * together, or closed together, take turns instead of one failing.
 */
function afterEarlierSaves<T>(node: string, save: () => Promise<T>): Promise<T> {
  const earlier = savesByComputer.get(node) ?? Promise.resolve()
  const run = earlier.then(save, save)
  const settled = run.catch(() => undefined)
  savesByComputer.set(node, settled)
  void settled.then(() => { if (savesByComputer.get(node) === settled) savesByComputer.delete(node) })
  return run
}

export async function writeThreadEditorFile(client: EditorClient, params: Record<string, unknown>, expectedRoot?: string): Promise<void> {
  const remote = remoteThreadOf(params)
  if (remote) {
    // The editor's save there, as `files.writeDirect` is here: the file as typed, inside the thread's folder.
    const save = { threadId: remote, path: params.path, content: params.content }
    await afterEarlierSaves(parseQualifiedId(remote)!.node, () => client.request('files.save', save))
    return
  }
  if (!expectedRoot || !supportsFileWorkspaceBinding(client.hello)) {
    throw new Error('This service cannot verify the workspace for this file. Reopen it after updating Mousse.')
  }
  await client.request('files.writeDirect', { ...params, expectedRoot })
}
