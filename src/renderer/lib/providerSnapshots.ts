import { useCallback, useEffect } from 'react'
import { create } from 'zustand'
import { describeStatus, type InstanceSnapshot, type ProviderSnapshotsEvent, type StatusDescription } from '../../shared/harness/status'
import type { HarnessCaps, HarnessDriverKind, ProviderOperationEvent, ProviderOperationKind, ProviderOperationStarted, ProviderScope, SignInPrompt } from '../../shared/harness/types'
import { legacyProviderForInstance, listingKey, type ModelOverride } from '../../shared/providerInstances'
import type { LlmModelOption, LlmProviderOption } from '../../shared/settings'
import { firstChatModel } from '../../shared/voiceModels'
import { useAppStore } from '../stores/appStore'
import { ipcErrorLine } from './errorText'
import { providerIconKey, syncInstanceIcons } from './providerIcons'
import { isApiInstance } from '../components/providers/providerView'
import { onRemoteOperationStarted, providersApi, readRemoteProviderEvents, startedRemotely } from './providersComputer'

/**
 * Provider instance snapshots as the daemon reports them (`providers.snapshots`), kept per scope
 * and updated from `providers.onSnapshots`. The providers page, the composer picker and the model
 * menus all read status, capabilities and model preferences from here; nothing in the renderer
 * works out a provider's status on its own.
 */

export const DEVICE_SCOPE: ProviderScope = { kind: 'device' }

/** The scope a thread works in: its project's overrides, or the device when it has none. */
export function projectScope(projectId: string | null | undefined): ProviderScope {
  return projectId ? { kind: 'project', projectId } : DEVICE_SCOPE
}

export function scopeKey(scope: ProviderScope): string {
  return scope.kind === 'device' ? 'device' : `project:${scope.projectId}`
}

/** Where the snapshots of another computer (Settings → Providers of it) are kept. */
export function computerKey(node: string): string {
  return `computer:${node}`
}

/** The key of `scope` on this computer, or of another computer's own list. */
function keyOf(scope: ProviderScope, node: string | undefined): string {
  return node ? computerKey(node) : scopeKey(scope)
}

interface ScopeState {
  snapshots?: InstanceSnapshot[]
  error?: string
  loading: boolean
}

interface ProviderSnapshotsState {
  /** Snapshots belong to one profile; switching profiles starts over. */
  profileId: string | null
  scopes: Record<string, ScopeState>
  /** The latest event of each provider operation, by operation id. */
  operations: Record<string, ProviderOperationEvent>
  /** The latest sign-in step each operation asked for (progress events do not replace it). */
  prompts: Record<string, SignInPrompt>
  /** The computer each operation started on another computer runs on, by operation id; absent for this computer's. */
  operationNodes: Record<string, string>
}

export const useProviderSnapshotsStore = create<ProviderSnapshotsState>(() => ({ profileId: null, scopes: {}, operations: {}, prompts: {}, operationNodes: {} }))

// Every logo of an ACP entry (pickers, thread rows, settings) follows the registry agent and the
// icon its snapshot carries.
useProviderSnapshotsStore.subscribe((state, previous) => {
  if (state.scopes === previous.scopes) return
  const byScope: Record<string, InstanceSnapshot[]> = {}
  for (const [key, scope] of Object.entries(state.scopes)) if (scope.snapshots) byScope[key] = scope.snapshots
  syncInstanceIcons(byScope)
})

/** What each key reads: a scope of this computer, or another computer's own list (`node`). */
const scopesByKey = new Map<string, { scope: ProviderScope; node?: string }>()
/** The newest load of each scope: an older reply never replaces a newer one. */
const latestLoads = new Map<string, number>()
let loadCount = 0
let listening = false

function setScope(key: string, patch: Partial<ScopeState>): void {
  useProviderSnapshotsStore.setState((state) => ({
    scopes: { ...state.scopes, [key]: { ...(state.scopes[key] ?? { loading: false }), ...patch } }
  }))
}

/**
 * Fetches the snapshots of `scope`, or with `node` that computer's own list; a failure keeps the last snapshots
 * and records the error.
 */
export async function loadProviderSnapshots(scope: ProviderScope, node?: string): Promise<void> {
  const key = keyOf(scope, node)
  const load = ++loadCount
  const binding = currentProfileBinding()
  latestLoads.set(key, load)
  scopesByKey.set(key, node ? { scope: DEVICE_SCOPE, node } : { scope })
  setScope(key, { loading: true })
  // A reply from before a profile switch, or one a newer load replaced, is dropped. The newest
  // load still ends the loading state of the profile it was made in.
  const settle = (patch: Partial<ScopeState>) => {
    if (latestLoads.get(key) !== load) return
    if (isCurrentProfileBinding(binding)) setScope(key, { ...patch, loading: false })
    else if (useProviderSnapshotsStore.getState().profileId === binding.profileId) setScope(key, { loading: false })
  }
  try {
    const snapshots = await providersApi(node).snapshots(scope)
    settle({ snapshots, error: undefined })
  } catch (error) {
    settle({ error: ipcErrorLine(error) || String(error) })
  }
}

/** A pushed change: take it for its scope, and refetch the other scopes on screen. */
export function applySnapshotsEvent(event: ProviderSnapshotsEvent): void {
  const key = scopeKey(event.scope)
  scopesByKey.set(key, { scope: event.scope })
  setScope(key, { snapshots: event.snapshots, error: undefined })
  for (const [other, state] of Object.entries(useProviderSnapshotsStore.getState().scopes)) {
    const read = scopesByKey.get(other)
    // Another computer's list is not changed by this computer's.
    if (other !== key && read && !read.node && state.snapshots && !state.loading) void loadProviderSnapshots(read.scope)
  }
}

/** How often the page of another computer asks it what happened, while nothing of this window runs there. */
export const REMOTE_EVENTS_IDLE_MS = 3_000
/** ...and while a sign-in, install or update this window started there runs. */
export const REMOTE_EVENTS_ACTIVE_MS = 1_000
/** How long an event of an operation whose start has not answered yet waits for it. */
const REMOTE_EARLY_MS = 10_000

/** Events of operations on another computer that arrived before the call that started them answered, by id, with their entry numbers. */
const earlyRemote = new Map<string, { node: string; at: number; events: Array<{ seq: number; event: ProviderOperationEvent }> }>()

/**
 * Keeps Settings → Providers of another computer current while it is on screen: asks that computer with
 * `providers.events` what happened to the operations this window started there and whether its entries changed.
 * An operation this window did not start is never applied, so nothing of an earlier page comes back. Ends with the
 * returned function, or when the window binds another profile. `onFirstRead` is called once the first read is answered
 * (or failed): an operation started from then on is followed from its first event.
 */
export function followRemoteProviders(node: string, onFirstRead?: () => void): () => void {
  const binding = currentProfileBinding()
  let stopped = false
  let cursor: number | undefined
  /**
   * What this window applied of the operations it started there, by operation (the last entry number): sent with the
   * next read so that computer forgets them. Other windows of this computer read the same entries; only this one
   * acknowledges its own operations, so a read of theirs never takes a prompt or outcome from this one.
   */
  const applied = new Map<string, number>()
  const apply = (event: ProviderOperationEvent, seq: number) => {
    applyOperationEvent(event, node)
    applied.set(event.operationId, Math.max(seq, applied.get(event.operationId) ?? 0))
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  let reload: ReturnType<typeof setTimeout> | undefined
  const running = () => {
    const state = useProviderSnapshotsStore.getState()
    return Object.values(state.operations).some(
      (event) => runsOn(state, event.operationId, node) && (event.phase === 'progress' || event.phase === 'prompt')
    )
  }
  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer)
    timer = stopped ? undefined : setTimeout(() => void tick(), ms)
  }
  const tick = async () => {
    timer = undefined
    if (stopped) return
    if (!isCurrentProfileBinding(binding)) return stop()
    try {
      const ack = Object.fromEntries(applied)
      const reply = await readRemoteProviderEvents(node, cursor, ack)
      if (stopped || !isCurrentProfileBinding(binding)) return
      // Acknowledged: forgotten there. A reply that never arrived acknowledges nothing, and the next read sends it again.
      for (const [operationId, seq] of Object.entries(ack)) if (applied.get(operationId) === seq) applied.delete(operationId)
      cursor = reply.cursor
      for (const entry of reply.events) {
        if (entry.kind === 'changed') {
          reload ??= setTimeout(() => {
            reload = undefined
            if (!stopped) void loadProviderSnapshots(DEVICE_SCOPE, node)
          }, LISTING_RELOAD_DELAY_MS)
        } else if (startedRemotely(node, entry.event.operationId)) apply(entry.event, entry.seq)
        else holdEarly(node, entry.event, entry.seq)
      }
    } catch {
      // That computer does not answer now: the next round asks again.
    }
    // The first read is where following starts: an operation started after it is followed from its first event.
    const first = onFirstRead
    onFirstRead = undefined
    first?.()
    schedule(running() ? REMOTE_EVENTS_ACTIVE_MS : REMOTE_EVENTS_IDLE_MS)
  }
  // An operation that just started here: its early events apply, and the next round comes soon.
  const offStarted = onRemoteOperationStarted((startedNode, operationId) => {
    if (startedNode !== node || stopped) return
    const held = earlyRemote.get(operationId)
    earlyRemote.delete(operationId)
    if (held && held.node === node) for (const { seq, event } of held.events) apply(event, seq)
    if (cursor !== undefined) schedule(REMOTE_EVENTS_ACTIVE_MS)
  })
  const stop = () => {
    stopped = true
    if (timer) clearTimeout(timer)
    if (reload) clearTimeout(reload)
    timer = reload = undefined
    offStarted()
  }
  void tick()
  return stop
}

function holdEarly(node: string, event: ProviderOperationEvent, seq: number): void {
  const now = Date.now()
  for (const [id, held] of earlyRemote) if (held.at + REMOTE_EARLY_MS <= now) earlyRemote.delete(id)
  const held = earlyRemote.get(event.operationId) ?? { node, at: now, events: [] }
  held.events.push({ seq, event })
  earlyRemote.set(event.operationId, held)
}

/**
 * The profile binding of this window when a request was made. The window can be bound to another
 * profile without reloading the renderer, so a deferred request or a late reply checks it first.
 */
export interface ProfileBinding {
  readonly profileId: string
  readonly epoch: number
}

let bindingEpoch = 0
let switchingProfiles = 0
useAppStore.subscribe((state, previous) => {
  if (state.profileId !== previous.profileId) bindingEpoch += 1
})

export function currentProfileBinding(): ProfileBinding {
  return { profileId: useAppStore.getState().profileId, epoch: bindingEpoch }
}

/** Still the window's binding: no profile switch since, and none under way. */
export function isCurrentProfileBinding(binding: ProfileBinding): boolean {
  return switchingProfiles === 0 && binding.epoch === bindingEpoch && binding.profileId === useAppStore.getState().profileId
}

/**
 * The window starts binding another profile: requests made before are dropped, and so are those
 * made until the switch ends. Call the returned function when it ends, saying whether it switched.
 */
export function beginProfileSwitch(): (switched: boolean) => void {
  bindingEpoch += 1
  switchingProfiles += 1
  let ended = false
  return (switched) => {
    if (ended) return
    ended = true
    switchingProfiles -= 1
    if (switched) bindingEpoch += 1
  }
}

/**
 * The snapshot a command returned, merged into its scope (it reaches other scopes by event), or with `node` into
 * that computer's list. With the binding the command was sent in, a reply from before a profile switch is dropped.
 */
export function applySnapshot(snapshot: InstanceSnapshot, binding?: ProfileBinding, node?: string): void {
  if (binding && !isCurrentProfileBinding(binding)) return
  const state = useProviderSnapshotsStore.getState()
  if (state.profileId !== useAppStore.getState().profileId) return
  const key = keyOf(snapshot.scope, node)
  const current = state.scopes[key]?.snapshots
  if (!current) return
  const index = current.findIndex((entry) => entry.instanceId === snapshot.instanceId)
  // Another computer never puts launch values in a change's reply (it may be answered again later). Where the list
  // shows them, they stay until the list is read again, which tells what this computer may see now.
  const shown = index < 0 ? undefined : launchConfigOf(current[index]!)
  const incoming = launchConfigOf(snapshot)
  let merged = snapshot
  if (node && incoming?.launchHidden === true && shown && shown.launchHidden !== true) {
    merged = { ...snapshot, config: { ...incoming, args: shown.args, env: shown.env, launchHidden: undefined } } as InstanceSnapshot
    void loadProviderSnapshots(DEVICE_SCOPE, node)
  }
  const next = index < 0 ? [...current, merged] : current.map((entry, at) => (at === index ? merged : entry))
  setScope(key, { snapshots: next })
}

function launchConfigOf(snapshot: InstanceSnapshot): { args?: unknown; env?: unknown; launchHidden?: unknown } | undefined {
  const config = (snapshot as InstanceSnapshot & { config?: unknown }).config
  return config && typeof config === 'object' ? (config as { args?: unknown; env?: unknown; launchHidden?: unknown }) : undefined
}

/** Drops a removed instance from this computer's scopes, or with `node` from that computer's list. */
export function removeSnapshot(instanceId: string, node?: string): void {
  const remote = node ? computerKey(node) : undefined
  useProviderSnapshotsStore.setState((state) => ({
    scopes: Object.fromEntries(
      Object.entries(state.scopes).map(([key, value]) => [
        key,
        value.snapshots && (remote ? key === remote : !key.startsWith('computer:'))
          ? { ...value, snapshots: value.snapshots.filter((entry) => entry.instanceId !== instanceId) }
          : value
      ])
    )
  }))
}

/** An event of an operation of this computer, or with `node` of one this computer started on that computer. */
export function applyOperationEvent(event: ProviderOperationEvent, node?: string): void {
  useProviderSnapshotsStore.setState((state) => ({
    operations: { ...state.operations, [event.operationId]: event },
    prompts: event.phase === 'prompt' ? { ...state.prompts, [event.operationId]: event.prompt } : state.prompts,
    operationNodes:
      node && state.operationNodes[event.operationId] !== node ? { ...state.operationNodes, [event.operationId]: node } : state.operationNodes
  }))
}

export function clearOperation(operationId: string): void {
  useProviderSnapshotsStore.setState((state) => {
    const operations = { ...state.operations }
    const prompts = { ...state.prompts }
    const operationNodes = { ...state.operationNodes }
    delete operations[operationId]
    delete prompts[operationId]
    delete operationNodes[operationId]
    return { operations, prompts, operationNodes }
  })
}

/** Whether an operation runs on `node` (another computer), or on this computer without one. */
export function runsOn(state: Pick<ProviderSnapshotsState, 'operationNodes'>, operationId: string, node: string | undefined): boolean {
  return state.operationNodes[operationId] === node
}

type FinishedOperation = Extract<ProviderOperationEvent, { phase: 'completed' | 'failed' | 'cancelled' }>

function finished(event: ProviderOperationEvent | undefined): event is FinishedOperation {
  return event?.phase === 'completed' || event?.phase === 'failed' || event?.phase === 'cancelled'
}

/** What a model listing reads from an event: install progress and check times are left out. */
function listingSignature(event: ProviderSnapshotsEvent): string {
  return JSON.stringify([
    event.voices,
    event.snapshots.map((snapshot) => [
      snapshot.instanceId,
      snapshot.displayName,
      snapshot.enabled.effective,
      snapshot.auth.state,
      snapshot.install.state,
      snapshot.models.entries.map((model) => [model.id, model.hidden, model.favorite])
    ])
  ])
}

/** How long a burst of snapshot events is gathered before listings are read again. */
export const LISTING_RELOAD_DELAY_MS = 250

/**
 * Calls `reload` when what the model listings show may have changed: a snapshots event whose
 * instances, switches, sign-ins, installs, models or voice models differ from the last one of its scope. Bursts
 * (a probe per instance, a download's progress) are gathered into one call.
 */
export function onProviderListingsChanged(reload: () => void, delayMs = LISTING_RELOAD_DELAY_MS): () => void {
  const last = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const unsubscribe = window.mousse.providers.onSnapshots((event) => {
    const key = scopeKey(event.scope)
    const signature = listingSignature(event)
    if (last.get(key) === signature) return
    last.set(key, signature)
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      reload()
    }, delayMs)
  })
  return () => {
    if (timer) clearTimeout(timer)
    unsubscribe()
  }
}

/** Operations someone waits on (`operationOutcome`), so a lost connection can end them. */
const awaited = new Map<string, ProviderOperationStarted>()

/**
 * Resolves with the operation's last event once it completed, failed or was cancelled. The event
 * may arrive before the call that started the operation returned, so the store is read first. An
 * operation the service can no longer finish (it restarted, or the profile switched) ends as failed.
 */
export function operationOutcome(started: ProviderOperationStarted): Promise<FinishedOperation> {
  ensureListening()
  const { operationId } = started
  const current = useProviderSnapshotsStore.getState().operations[operationId]
  if (finished(current)) return Promise.resolve(current)
  awaited.set(operationId, started)
  return new Promise((resolve) => {
    const unsubscribe = useProviderSnapshotsStore.subscribe((state) => {
      const event = state.operations[operationId]
      if (!finished(event)) return
      unsubscribe()
      awaited.delete(operationId)
      resolve(event)
    })
  })
}

/**
 * Ends every running or awaited operation as failed: the service that ran them restarted (its
 * operations are gone), or the window moved to another profile. Their dialogs stop waiting.
 */
export function failRunningOperations(message: (kind: ProviderOperationKind) => string): void {
  const { operations } = useProviderSnapshotsStore.getState()
  const running = new Map<string, ProviderOperationStarted>(awaited)
  for (const event of Object.values(operations)) {
    if (event.phase === 'progress' || event.phase === 'prompt') running.set(event.operationId, event)
  }
  for (const { operationId, instanceId, kind } of running.values()) {
    applyOperationEvent({ operationId, instanceId, kind, phase: 'failed', error: { code: 'protocol', message: message(kind), instanceId } })
  }
}

/** What an operation's caller is told when the service connection came back and it may be gone. */
const LOST: Record<ProviderOperationKind, string> = {
  sign_in: 'The connection to the Mousse service was lost. Start the sign-in again.',
  install: 'The connection to the Mousse service was lost during the install. Try again.',
  update: 'The connection to the Mousse service was lost during the update. Try again.',
  rollback: 'The connection to the Mousse service was lost while rolling back. Try again.'
}

function ensureListening(): void {
  if (listening || typeof window === 'undefined' || !window.mousse?.providers?.onSnapshots) return
  listening = true
  window.mousse.providers.onSnapshots(applySnapshotsEvent)
  window.mousse.providers.onOperation((event) => applyOperationEvent(event))
  window.mousse.providers.onServiceRestarted?.(() => {
    failRunningOperations((kind) => LOST[kind])
    // Changes pushed while the window was not connected never arrived: read every scope on screen again.
    void reloadLoadedScopes()
  })
}

/**
 * Reads every scope that has snapshots again (a missed change, a reconnect); with `thisComputer`, only this
 * computer's (a pending sign-in here never waits on another computer).
 */
function reloadLoadedScopes(options: { thisComputer?: boolean } = {}): Promise<void> {
  const loads: Array<Promise<void>> = []
  for (const [key, state] of Object.entries(useProviderSnapshotsStore.getState().scopes)) {
    const read = scopesByKey.get(key)
    if (options.thisComputer && read?.node) continue
    if (read && state.snapshots && !state.loading) loads.push(loadProviderSnapshots(read.scope, read.node))
  }
  return Promise.all(loads).then(() => undefined)
}

// ---------------------------------------------------------------------------------------------
// Sign-in changes

/** Who an instance is signed in as, as far as a page showing it cares. */
function signInSignature(snapshot: InstanceSnapshot): string {
  return JSON.stringify([snapshot.auth.state, snapshot.auth.account?.id ?? null, snapshot.auth.account?.label ?? null])
}

/**
 * Calls `changed` when an instance signs in, signs out, changes account or its settings file changes, as snapshots events
 * report it (an instance added or removed counts too). Bursts are gathered into one call. Pages that
 * show sign-in state without reading the snapshot store (the usage page) read again from here.
 */
export function onProviderSignInChanged(changed: () => void, delayMs = LISTING_RELOAD_DELAY_MS): () => void {
  const last = new Map<string, string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  const unsubscribe = window.mousse.providers.onSnapshots((event) => {
    const key = scopeKey(event.scope)
    // A change to the provider's own settings file (another base URL, key or proxy) counts too.
    const signature = JSON.stringify(event.snapshots.map((snapshot) => [snapshot.instanceId, signInSignature(snapshot), snapshot.settingsFile?.revision ?? null]))
    const previous = last.get(key)
    last.set(key, signature)
    // The first event of a scope is the baseline: nothing is known to have changed yet.
    if (previous === undefined || previous === signature) return
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      timer = undefined
      changed()
    }, delayMs)
  })
  return () => {
    if (timer) clearTimeout(timer)
    unsubscribe()
  }
}

/** How often a pending sign-in is checked again. */
export const PENDING_SIGN_IN_POLL_MS = 2_000
/** How long after a sign-in starts the page keeps checking by itself. */
export const PENDING_SIGN_IN_WINDOW_MS = 2 * 60_000
/**
 * Every this many polls the instance is checked in full (`recheck`): a sign-in finished outside
 * Mousse (a terminal, another app) is only learned that way. The other polls read what the service
 * already knows, which is cheap.
 */
export const PENDING_SIGN_IN_RECHECK_EVERY = 3

interface PendingSignIn {
  timer?: ReturnType<typeof setTimeout>
  stopped: boolean
}

const pendingSignIns = new Map<string, PendingSignIn>()

/** The instance's snapshots on this computer (every scope), or with `node` in that computer's list. */
function snapshotsOf(instanceId: string, node?: string): InstanceSnapshot[] {
  const remote = node ? computerKey(node) : undefined
  return Object.entries(useProviderSnapshotsStore.getState().scopes)
    .filter(([key]) => (remote ? key === remote : !key.startsWith('computer:')))
    .flatMap(([, state]) => (state.snapshots ?? []).filter((entry) => entry.instanceId === instanceId))
}

function signInOperations(instanceId: string, node?: string): ProviderOperationEvent[] {
  const state = useProviderSnapshotsStore.getState()
  return Object.values(state.operations).filter(
    (event) => event.instanceId === instanceId && event.kind === 'sign_in' && runsOn(state, event.operationId, node)
  )
}

/**
 * The user started signing `instanceId` in (in Mousse, or by copying its terminal command). The
 * service reports a sign-in it runs when it ends, and a sign-in elsewhere only on its next check; so
 * until the instance reads signed in, the page reads its status again every
 * `PENDING_SIGN_IN_POLL_MS`, for at most `PENDING_SIGN_IN_WINDOW_MS`. It stops as soon as the
 * instance is signed in (as someone new, or after a sign-in Mousse ran completed), when that
 * sign-in fails or is cancelled, or when the returned function (or `stopPendingSignIns`) is called.
 */
export function watchPendingSignIn(instanceId: string, node?: string): () => void {
  // Starting again (Try again) replaces the earlier watch, and its two-minute window.
  const watchKey = node ? `${computerKey(node)}/${instanceId}` : instanceId
  const previous = pendingSignIns.get(watchKey)
  if (previous) {
    previous.stopped = true
    if (previous.timer) clearTimeout(previous.timer)
  }
  const pending: PendingSignIn = { stopped: false }
  pendingSignIns.set(watchKey, pending)
  const binding = currentProfileBinding()
  const startedAt = Date.now()
  const before = new Set(snapshotsOf(instanceId, node).map(signInSignature))
  const wasSignedIn = snapshotsOf(instanceId, node).some((entry) => entry.auth.state === 'signed_in')
  // Operations of this instance already finished are not this sign-in's outcome.
  const earlier = new Set(signInOperations(instanceId, node).map((event) => `${event.operationId}:${event.phase}`))
  const stop = () => {
    pending.stopped = true
    if (pending.timer) clearTimeout(pending.timer)
    if (pendingSignIns.get(watchKey) === pending) pendingSignIns.delete(watchKey)
  }
  const ended = () => signInOperations(instanceId, node).filter((event) => finished(event) && !earlier.has(`${event.operationId}:${event.phase}`))
  const abandoned = () => ended().some((event) => event.phase !== 'completed')
  // Asked only after a reading, so a completed sign-in still gets one: its account may be new.
  const done = (): boolean => {
    const signedIn = snapshotsOf(instanceId, node).filter((entry) => entry.auth.state === 'signed_in')
    if (!signedIn.length) return false
    return !wasSignedIn || ended().length > 0 || signedIn.some((entry) => !before.has(signInSignature(entry)))
  }
  let polls = 0
  const tick = async () => {
    pending.timer = undefined
    if (pending.stopped) return
    if (!isCurrentProfileBinding(binding) || Date.now() - startedAt >= PENDING_SIGN_IN_WINDOW_MS || abandoned()) return stop()
    polls += 1
    const running = signInOperations(instanceId, node).some((event) => event.phase === 'progress' || event.phase === 'prompt')
    try {
      // While Mousse runs the sign-in it reports the end itself; a full check is for the rest.
      if (!running && polls % PENDING_SIGN_IN_RECHECK_EVERY === 0)
        applySnapshot(await providersApi(node).instances.recheck(instanceId), binding, node)
      else if (node) await loadProviderSnapshots(DEVICE_SCOPE, node)
      else await reloadLoadedScopes({ thisComputer: true })
    } catch {
      // The next poll tries again; the manual refresh stays at hand.
    }
    if (pending.stopped) return
    if (done()) return stop()
    pending.timer = setTimeout(() => void tick(), PENDING_SIGN_IN_POLL_MS)
  }
  pending.timer = setTimeout(() => void tick(), PENDING_SIGN_IN_POLL_MS)
  return stop
}

/**
 * The page showing sign-ins closed: nothing of its computer (this one, or with `node` another) is checked by itself
 * any more. Watches of other computers' pages go on.
 */
export function stopPendingSignIns(node?: string): void {
  const prefix = node ? `${computerKey(node)}/` : undefined
  for (const [key, pending] of [...pendingSignIns]) {
    if (prefix ? !key.startsWith(prefix) : key.startsWith('computer:')) continue
    pending.stopped = true
    if (pending.timer) clearTimeout(pending.timer)
    pendingSignIns.delete(key)
  }
}

function ensureProfile(profileId: string): void {
  if (useProviderSnapshotsStore.getState().profileId === profileId) return
  // Operations of the other profile are not reported here any more: whoever waits on one stops.
  failRunningOperations((kind) => (kind === 'sign_in' ? 'The profile changed before the sign-in finished.' : 'The profile changed before this finished.'))
  scopesByKey.clear()
  latestLoads.clear()
  earlyRemote.clear()
  useProviderSnapshotsStore.setState({ profileId, scopes: {}, operations: {}, prompts: {}, operationNodes: {} })
}

export interface ProviderSnapshotsView {
  /** Undefined until the first load finishes (or when it failed and there is nothing older). */
  snapshots: InstanceSnapshot[] | undefined
  error: string | undefined
  loading: boolean
  reload: () => Promise<void>
}

/**
 * The snapshots of `scope`, or with `node` that computer's own list, loaded on first use and kept current by pushed
 * changes (another computer's by its notices). With `load` false nothing is read: a list already read is returned.
 */
export function useProviderSnapshots(scope: ProviderScope, node?: string, load = true): ProviderSnapshotsView {
  const profileId = useAppStore((state) => state.profileId)
  const key = keyOf(scope, node)
  const state = useProviderSnapshotsStore((store) => (store.profileId === profileId ? store.scopes[key] : undefined))
  const projectId = scope.kind === 'project' ? scope.projectId : undefined
  const reload = useCallback(() => loadProviderSnapshots(node ? DEVICE_SCOPE : projectScope(projectId), node), [projectId, node])
  useEffect(() => {
    if (!load) return
    ensureProfile(profileId)
    ensureListening()
    const current = useProviderSnapshotsStore.getState().scopes[key]
    if (!current?.snapshots && !current?.loading) void reload()
  }, [profileId, key, reload, load])
  return { snapshots: state?.snapshots, error: state?.error, loading: state?.loading ?? true, reload }
}

/**
 * Keeps this computer's snapshots loaded outside any page (the update button reads their updates)
 * and calls `changed` with them whenever they change, the first time at once. Remote computers'
 * providers are not included.
 */
export function watchDeviceSnapshots(changed: (snapshots: InstanceSnapshot[] | undefined) => void): () => void {
  const key = scopeKey(DEVICE_SCOPE)
  const sync = (): void => {
    ensureProfile(useAppStore.getState().profileId)
    ensureListening()
    const current = useProviderSnapshotsStore.getState().scopes[key]
    if (!current?.snapshots && !current?.loading) void loadProviderSnapshots(DEVICE_SCOPE)
  }
  sync()
  const offProfile = useAppStore.subscribe((state, previous) => {
    if (state.profileId !== previous.profileId) sync()
  })
  const offSnapshots = useProviderSnapshotsStore.subscribe((state, previous) => {
    const next = state.scopes[key]?.snapshots
    if (next !== previous.scopes[key]?.snapshots) changed(next)
  })
  changed(useProviderSnapshotsStore.getState().scopes[key]?.snapshots)
  return () => {
    offProfile()
    offSnapshots()
  }
}

/** An operation of the instance that is still running (progress or waiting on a prompt), here or with `node` there. */
export function useRunningOperation(instanceId: string, node?: string): ProviderOperationEvent | undefined {
  return useProviderSnapshotsStore((store) =>
    Object.values(store.operations).find(
      (event) =>
        event.instanceId === instanceId && (event.phase === 'progress' || event.phase === 'prompt') && runsOn(store, event.operationId, node)
    )
  )
}

// ---------------------------------------------------------------------------------------------
// Model pickers

/** What an entry says the agent can do: all of it from a snapshot, only its permission modes from a listing (`LlmProviderOption.caps`). */
type PickerCaps = NonNullable<LlmProviderOption['caps']> & Partial<HarnessCaps>

/** A catalog entry with what the instance's snapshot reports, when there is one. */
export type ProviderWithStatus = LlmProviderOption & { caps?: PickerCaps; status?: StatusDescription }

/** A picker entry: one provider instance and its visible models, with what the daemon reports. */
export interface PickerProvider extends LlmProviderOption {
  instanceId: string
  /** The `llmProvider` name a selection on this instance stores. */
  llmProvider: string
  caps?: PickerCaps
  status?: StatusDescription
}

/** The context gauge shows unless the instance reports no context usage (never a made-up figure). */
export function showsContextGauge(provider: ProviderWithStatus | undefined): boolean {
  return provider?.caps?.contextUsage !== 'none'
}

/**
 * The `llmProvider` name for an instance. Entries on this computer's own setup keep the picker id they always had
 * (`claude-subscription`, `codex`, a pi-ai provider id), so stored favorites and selections still
 * match; added instances are told apart by their instance id.
 */
export function llmProviderOf(snapshot: Pick<InstanceSnapshot, 'instanceId' | 'driver'>): string {
  // Drivers without a legacy name (`''`) are named by their instance.
  return legacyProviderForInstance(snapshot.instanceId, snapshot) || snapshot.instanceId
}

export function pickerIdOf(snapshot: Pick<InstanceSnapshot, 'instanceId' | 'driver' | 'builtIn'>): string {
  return snapshot.builtIn ? llmProviderOf(snapshot) : snapshot.instanceId
}

function pickerModel(model: InstanceSnapshot['models']['entries'][number], catalog: LlmModelOption | undefined): LlmModelOption {
  const efforts = model.capabilities.efforts.length > 0 ? model.capabilities.efforts : catalog?.efforts
  const defaultEffort = model.capabilities.defaultEffort ?? catalog?.defaultEffort
  const effortDescriptions = model.capabilities.effortDescriptions ?? catalog?.effortDescriptions
  return {
    id: model.id,
    label: model.label,
    ...(efforts && efforts.length > 0 ? { efforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
    ...(effortDescriptions ? { effortDescriptions } : {}),
    ...(model.capabilities.thinkingOff === false || catalog?.thinkingOff === false ? { thinkingOff: false as const } : {}),
    ...(catalog?.speed ? { speed: catalog.speed } : {}),
    ...(catalog?.speech ? { speech: true as const } : {}),
    ...(model.older ? { older: true as const } : {})
  }
}

/**
 * A model's list entries in a picker: the model, then one variant per other speed it runs at
 * (`opus:fast`), so the picker's speed control offers it. Snapshots list the model once.
 */
function withSpeedVariants(model: LlmModelOption, speeds: readonly ('fast' | 'slow')[] | undefined): LlmModelOption[] {
  if (!speeds?.length || model.speed) return [model]
  return [model, ...speeds.map((speed) => ({ ...model, id: `${model.id}:${speed}`, speed }))]
}

/**
 * Mousse's provider order, the same on the providers page and in every model picker. A data
 * table: model APIs (many instances of one driver) sort by name, agents keep the order they were added in.
 */
const DRIVER_ORDER: Record<HarnessDriverKind, { rank: number; byName: boolean }> = {
  claude: { rank: 0, byName: false },
  codex: { rank: 1, byName: false },
  antigravity: { rank: 2, byName: false },
  cursor: { rank: 3, byName: true },
  opencode: { rank: 5, byName: true },
  acp: { rank: 6, byName: true },
  pi: { rank: 7, byName: true }
}

/**
 * Instances in display order: agents by driver (Claude Code, Codex, Antigravity), the entry on
 * this computer's own setup before the other accounts, then model APIs by name.
 */
export function sortInstances<T extends Pick<InstanceSnapshot, 'driver' | 'builtIn' | 'displayName'>>(snapshots: readonly T[]): T[] {
  return snapshots
    .map((snapshot, index) => ({ snapshot, index }))
    .sort((a, b) => {
      const order = DRIVER_ORDER[a.snapshot.driver]
      const byDriver = order.rank - DRIVER_ORDER[b.snapshot.driver].rank
      if (byDriver !== 0) return byDriver
      if (order.byName) return a.snapshot.displayName.localeCompare(b.snapshot.displayName, undefined, { sensitivity: 'base' })
      if (a.snapshot.builtIn !== b.snapshot.builtIn) return a.snapshot.builtIn ? -1 : 1
      return a.index - b.index
    })
    .map((entry) => entry.snapshot)
}

/**
 * The composer picker's providers in display order, with their visible models in saved order.
 * Before snapshots arrive, use the daemon's configured provider catalog.
 */
export function pickerProviders(snapshots: readonly InstanceSnapshot[] | undefined, catalog: readonly LlmProviderOption[]): PickerProvider[] {
  // The same lists give the same entries, so the model lists keep their identity across thread switches and
  // what is worked out from them (the model families, `groupModelsByFamily`) is not worked out again.
  const byCatalog = snapshots ? pickerProvidersMade.get(snapshots) : undefined
  const made = snapshots ? byCatalog?.get(catalog) : catalogProvidersMade.get(catalog)
  if (made) return made
  const providers = makePickerProviders(snapshots, catalog)
  if (!snapshots) catalogProvidersMade.set(catalog, providers)
  else if (byCatalog) byCatalog.set(catalog, providers)
  else pickerProvidersMade.set(snapshots, new WeakMap([[catalog, providers]]))
  return providers
}

/** Picker entries already made, by the snapshots and the catalog they were made from (both replaced, never changed). */
const pickerProvidersMade = new WeakMap<readonly InstanceSnapshot[], WeakMap<readonly LlmProviderOption[], PickerProvider[]>>()
const catalogProvidersMade = new WeakMap<readonly LlmProviderOption[], PickerProvider[]>()

function makePickerProviders(snapshots: readonly InstanceSnapshot[] | undefined, catalog: readonly LlmProviderOption[]): PickerProvider[] {
  if (!snapshots) {
    return catalog.flatMap((provider) => provider.instanceId && provider.models.length ? [{
      ...provider,
      instanceId: provider.instanceId,
      llmProvider: provider.id,
      models: provider.models.flatMap((model) => withSpeedVariants(model, model.speeds))
    }] : [])
  }
  const providers: PickerProvider[] = []
  for (const snapshot of sortInstances(snapshots)) {
    if (!snapshot.enabled.effective) continue
    const listed = catalog.find((provider) => provider.instanceId === snapshot.instanceId)
    // Default agent entries can report fallback models before the user connects them.
    // Added accounts and model APIs remain visible while they need attention.
    if (snapshot.builtIn && !isApiInstance(snapshot) &&
      (snapshot.auth.state === 'signed_out' || (snapshot.auth.state === 'unknown' && !listed?.models.length))) continue
    // The catalog's entry for each model, the first one listed under its id.
    const listedModels = new Map<string, LlmModelOption>()
    for (const entry of listed?.models ?? []) if (!listedModels.has(entry.id)) listedModels.set(entry.id, entry)
    const models = snapshot.models.entries
      .filter((model) => !model.hidden)
      .flatMap((model) => withSpeedVariants(pickerModel(model, listedModels.get(model.id)), model.capabilities.speeds ?? listedModels.get(model.id)?.speeds))
    if (models.length === 0) continue
    providers.push({
      id: pickerIdOf(snapshot),
      instanceId: snapshot.instanceId,
      llmProvider: llmProviderOf(snapshot),
      label: snapshot.displayName,
      models,
      caps: snapshot.caps,
      ...(snapshot.permissionLimits ? { permissionLimits: snapshot.permissionLimits } : {}),
      status: describeStatus(snapshot)
    })
  }
  return providers
}

/** The picker label of a selected instance. */
export function pickerIdFor(selection: { instanceId?: string; llmProvider: string }, providers: readonly PickerProvider[]): string {
  if (selection.instanceId) {
    const byInstance = providers.find((provider) => provider.instanceId === selection.instanceId)
    if (byInstance) return byInstance.id
  }
  return selection.instanceId ? selection.llmProvider || selection.instanceId : ''
}

/**
 * The model a composer starts on when no usable default was chosen: the first provider in picker
 * order that is ready (else the first offered at all), on its first listed model, which a provider
 * lists as its default. Models known to be for speech do not count. Undefined while the picker offers nothing else.
 */
export function fallbackModel(providers: readonly PickerProvider[]): ModelOverride | undefined {
  const offered = providers.filter((provider) => firstChatModel(provider.models))
  const provider = offered.find((entry) => entry.status?.tone === 'ready') ?? offered[0]
  if (!provider) return undefined
  return {
    instanceId: provider.instanceId,
    llmProvider: provider.llmProvider,
    model: firstChatModel(provider.models)!.id
  }
}

/** The selection names a model on a provider the picker offers (a default on a provider switched off or removed does not). */
export function pickerOffers(selection: { instanceId?: string; llmProvider: string; model: string }, providers: readonly PickerProvider[]): boolean {
  if (!selection.model) return false
  return providers.some((provider) => provider.instanceId === selection.instanceId)
}

/**
 * Whether the picker lists this very model: its instance is offered and the model is among that instance's models.
 * With snapshots, a hidden model and an instance turned off (here or for the project) are not listed.
 */
export function pickerListsModel(selection: { instanceId?: string; llmProvider: string; model: string }, providers: readonly PickerProvider[]): boolean {
  if (!selection.model) return false
  return providers.some((provider) => provider.instanceId === selection.instanceId && provider.models.some((model) => model.id === selection.model))
}

/**
 * Whether what an instance offers is still to come: it is on and no check of it has finished. The service sends every
 * instance each time one check ends, so in its first seconds a list can be there without this one's models.
 */
export function awaitsFirstCheck(instanceId: string | undefined, snapshots: readonly InstanceSnapshot[] | undefined): boolean {
  const snapshot = snapshots?.find((entry) => entry.instanceId === instanceId)
  return Boolean(snapshot?.enabled.effective && !snapshot.lastGoodAt && (!snapshot.checkedAt || snapshot.stale))
}

/**
 * The model a composer picks by itself: only on this computer, for a thread without a model of its
 * own, once the profile default is read and the picker does not offer it. A model or default chosen
 * by hand always wins.
 */
export function composerAutoModel(input: {
  remote: boolean
  threadModel: unknown
  profileDefault: ModelOverride | undefined
  providers: readonly PickerProvider[]
}): ModelOverride | undefined {
  if (input.remote || input.threadModel || !input.profileDefault) return undefined
  return pickerOffers(input.profileDefault, input.providers) ? undefined : fallbackModel(input.providers)
}

/**
 * The model the composer on this computer shows once settings are read: the thread's own, else the
 * one it starts on by itself, else the profile default. Undefined when there is none yet (no default,
 * providers still loading): the composer keeps the model it shows rather than reading "Select model".
 */
export function composerSelection(input: {
  threadModel: ModelOverride | undefined
  profileDefault: ModelOverride
  providers: readonly PickerProvider[]
}): ModelOverride | undefined {
  if (input.threadModel?.model) return input.threadModel
  const auto = composerAutoModel({ remote: false, threadModel: undefined, profileDefault: input.profileDefault, providers: input.providers })
  return auto ?? (input.profileDefault.model ? input.profileDefault : undefined)
}

/** Another computer's thread model, or the default its own picker offers. */
export function remoteComposerSelection(
  threadModel: ModelOverride | undefined,
  remoteDefault: { instanceId?: string; llmProvider?: string; model: string; effort?: string } | null | undefined,
  providers: readonly PickerProvider[]
): ModelOverride | undefined {
  if (threadModel) return threadModel
  const known = remoteDefault?.instanceId ? { ...remoteDefault, instanceId: remoteDefault.instanceId, llmProvider: remoteDefault.llmProvider ?? '' } : undefined
  return known && pickerOffers(known, providers) ? known : fallbackModel(providers)
}

/** Model ids hidden or starred per instance, from device snapshots (prefs are not per project). */
export function modelPrefsByInstance(snapshots: readonly InstanceSnapshot[] | undefined): Map<string, { hidden: Set<string>; favorites: Set<string> }> {
  const prefs = new Map<string, { hidden: Set<string>; favorites: Set<string> }>()
  for (const snapshot of snapshots ?? []) {
    prefs.set(snapshot.instanceId, {
      hidden: new Set(snapshot.models.entries.filter((model) => model.hidden).map((model) => model.id)),
      favorites: new Set(snapshot.models.entries.filter((model) => model.favorite).map((model) => model.id))
    })
  }
  return prefs
}

/** Initials for a name: "Work" → "W", "Personal Max" → "PM", "2" → "2". */
function initials(words: readonly string[]): string {
  if (words.length === 1 && /^\d+$/.test(words[0]!)) return words[0]!.slice(0, 2)
  return words
    .slice(0, 2)
    .map((word) => Array.from(word)[0]?.toUpperCase() ?? '')
    .join('')
}

/**
 * Instance badges: where two picker entries share a logo (two Claude Code accounts), every
 * entry after the first gets a small badge with what sets its name apart ("Claude Code 2" → "2").
 * Keyed by entry key; entries with a logo of their own get none.
 */
export function instanceBadges(entries: ReadonlyArray<{ key: string; iconKey: string; label: string }>): Map<string, string> {
  const badges = new Map<string, string>()
  const firstByIcon = new Map<string, string>()
  for (const entry of entries) {
    const first = firstByIcon.get(entry.iconKey)
    if (first === undefined) {
      firstByIcon.set(entry.iconKey, entry.label)
      continue
    }
    const words = entry.label.trim().split(/\s+/u).filter(Boolean)
    const shared = new Set(first.trim().toLowerCase().split(/\s+/u))
    const distinct = words.filter((word) => !shared.has(word.toLowerCase()))
    const badge = initials(distinct.length > 0 ? distinct : words)
    if (badge) badges.set(entry.key, badge)
  }
  return badges
}

/**
 * Instance badges for a picker's provider list, keyed by `listingKey`: matches `ModelFamilyMenu`
 * so the closed model button shows the same badge as the open menu's rail and rows.
 */
export function providerInstanceBadges(
  providers: ReadonlyArray<{ id: string; instanceId?: string; label: string; models?: readonly unknown[] }>
): Map<string, string> {
  const unique = new Map<string, { key: string; iconKey: string; label: string }>()
  for (const provider of providers) {
    if (provider.models && provider.models.length === 0) continue
    const key = listingKey(provider)
    if (!unique.has(key)) unique.set(key, { key, iconKey: providerIconKey(provider.id), label: provider.label })
  }
  return instanceBadges([...unique.values()])
}

/**
 * The name of a picker listing's account when the picker lists another account of the same provider (by its logo, as
 * the badges group them): "Antigravity 2" beside "Antigravity". Undefined when it is the provider's only listing.
 */
export function providerAccountName(
  listing: { id: string; instanceId?: string; label: string },
  providers: ReadonlyArray<{ id: string; instanceId?: string; label: string; models?: readonly unknown[] }>
): string | undefined {
  const key = listingKey(listing)
  const icon = providerIconKey(listing.id)
  const other = providers.some((provider) =>
    listingKey(provider) !== key && (!provider.models || provider.models.length > 0) && providerIconKey(provider.id) === icon)
  return other && listing.label.trim() ? listing.label.trim() : undefined
}

/** Label and optional logo-corner badge for an instance, as sidebar rows and hover cards show it. */
export interface SnapshotInstanceInfo {
  label: string
  badge?: string
}

const snapshotInstanceInfoMade = new WeakMap<readonly InstanceSnapshot[], Map<string, SnapshotInstanceInfo>>()

function isPickerVisibleSnapshot(snapshot: InstanceSnapshot): boolean {
  if (!snapshot.enabled.effective) return false
  const hasVisibleModels = snapshot.models.entries.some((model) => !model.hidden)
  if (!hasVisibleModels) return false
  if (snapshot.builtIn && !isApiInstance(snapshot) && snapshot.auth.state === 'signed_out') return false
  return true
}

/**
 * Instance badges and display names computed from snapshots in picker order: active picker entries
 * come first so their badges match `ModelFamilyMenu`, followed by other entries so older
 * threads on a disabled second account still keep their badge. Indexed by `instanceId` and, for
 * built-in instances, also by their picker/legacy provider id.
 */
export function snapshotInstanceInfo(snapshots: readonly InstanceSnapshot[] | undefined): Map<string, SnapshotInstanceInfo> {
  if (!snapshots || snapshots.length === 0) return new Map()
  const cached = snapshotInstanceInfoMade.get(snapshots)
  if (cached) return cached
  const sorted = sortInstances(snapshots)
  const active = sorted.filter(isPickerVisibleSnapshot)
  const rest = sorted.filter((snapshot) => !isPickerVisibleSnapshot(snapshot))
  const ordered = [...active, ...rest]
  const badges = instanceBadges(
    ordered.map((snapshot) => ({
      key: snapshot.instanceId,
      iconKey: providerIconKey(pickerIdOf(snapshot)),
      label: snapshot.displayName
    }))
  )
  const info = new Map<string, SnapshotInstanceInfo>()
  for (const snapshot of ordered) {
    const badge = badges.get(snapshot.instanceId)
    const entry: SnapshotInstanceInfo = badge ? { label: snapshot.displayName, badge } : { label: snapshot.displayName }
    info.set(snapshot.instanceId, entry)
    if (snapshot.builtIn) {
      const legacyId = pickerIdOf(snapshot)
      if (!info.has(legacyId)) info.set(legacyId, entry)
    }
  }
  snapshotInstanceInfoMade.set(snapshots, info)
  return info
}
