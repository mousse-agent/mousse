import { useEffect, useRef } from 'react'
import { createStore } from 'zustand/vanilla'
import { isGroupMessageText } from '../../shared/groups'
import type {
  GroupCalls,
  GroupCapabilities,
  GroupCreationAdapter,
  GroupMethod,
  GroupSend,
  GroupsAdapter,
  GroupSummary,
  HostedGroupCalls,
  HostedGroupMethod,
  HostedGroupsState
} from '../../shared/groups'
import { useGroupsStore, type GroupView } from './groupsStore'
import { hostedCreation } from './hostedGroupCreation'
import { CHAT_JOIN_METHODS, chatGroupJoin } from './chatGroupJoin'

type Calls = GroupCalls & HostedGroupCalls & { 'groups.capabilities': [Record<string, never>, GroupCapabilities] }

type Attempt = { input: GroupSend; busy: boolean }
// Each profile attachment owns its own store. Display names and revisions can change.
const channelKey = (group: GroupSummary, channelId: string) =>
  JSON.stringify([group.groupId, channelId, group.myMemberId])
const key = (view: GroupView) => channelKey(view.group, view.channel.channelId)
const state = useGroupsStore.getState
const offline = () => Object.assign(new Error(), { code: 'offline' })

function conversation(
  call: <M extends GroupMethod>(method: M, input: GroupCalls[M][0]) => Promise<GroupCalls[M][1]>
) {
  const store = createStore(() => ({
    drafts: new Map<string, string>(),
    pending: new Map<string, Attempt>(),
    revision: 0
  }))
  function update(id: string, attempt?: Attempt) {
    const pending = new Map(store.getState().pending)
    if (attempt) pending.set(id, attempt)
    else pending.delete(id)
    // The pending operation becomes the sole owner of submitted text, even
    // when the response is lost and the user later dismisses the retry.
    if (attempt && store.getState().drafts.has(id)) {
      const drafts = new Map(store.getState().drafts)
      drafts.delete(id)
      store.setState({ pending, drafts })
    } else store.setState({ pending })
  }
  function invalidate() {
    store.setState((s) => ({ revision: s.revision + 1 }))
  }
  function current(view: GroupView): boolean {
    const s = state()
    return s.view === view && s.online && s.chat?.store === store
  }
  return {
    store,
    key,
    invalidate,
    edit(view: GroupView, text: string) {
      const id = key(view)
      if (
        !current(view) ||
        store.getState().pending.has(id) ||
        (view.channel.adminsOnly && view.group.role === 'member')
      )
        return
      const drafts = new Map(store.getState().drafts)
      if (text) drafts.set(id, text)
      else drafts.delete(id)
      store.setState({ drafts })
    },
    forgetDrafts(group?: GroupSummary, channelId?: string) {
      const drafts = new Map(store.getState().drafts)
      if (!group) drafts.clear()
      else if (channelId) drafts.delete(channelKey(group, channelId))
      else for (const channel of group.channels) drafts.delete(channelKey(group, channel.channelId))
      store.setState({ drafts })
    },
    reconcile(groups: GroupSummary[]) {
      const { drafts, pending } = store.getState()
      if (!drafts.size && !pending.size) return
      const allowed = new Set(
        groups.flatMap((g) => g.channels.map((c) => channelKey(g, c.channelId)))
      )
      store.setState({
        drafts: new Map([...drafts].filter(([id]) => allowed.has(id))),
        pending: new Map([...pending].filter(([id]) => allowed.has(id)))
      })
    },
    interrupt() {
      for (const [id, attempt] of store.getState().pending) {
        if (attempt.busy) update(id, { ...attempt, busy: false })
      }
    },
    async open(view: GroupView, after?: string) {
      if (!current(view)) throw offline()
      const groupId = view.group.groupId,
        channelId = view.channel.channelId
      const page = await call('groups.open', {
        groupId,
        channelId,
        ...(after === undefined ? {} : { after })
      })
      if (!current(view) || page.groupId !== groupId || page.channelId !== channelId)
        throw offline()
      if (
        state().groups.some(
          (g) =>
            g.groupId === groupId && g.channels.some((c) => c.channelId === channelId && c.unread)
        )
      ) {
        useGroupsStore.setState({
          groups: state().groups.map((g) =>
            g.groupId !== groupId
              ? g
              : {
                  ...g,
                  channels: g.channels.map((c) =>
                    c.channelId === channelId ? { ...c, unread: 0 } : c
                  )
                }
          )
        })
      }
      return page
    },
    async send(view: GroupView, text?: string) {
      const { group, channel } = view
      if (!current(view) || (channel.adminsOnly && group.role === 'member')) return
      const id = key(view)
      const previous = store.getState().pending.get(id)
      if (previous?.busy || (previous ? text !== undefined : !isGroupMessageText(text))) return
      const input: GroupSend = previous?.input ?? {
        groupId: group.groupId,
        channelId: channel.channelId,
        clientMessageId: crypto.randomUUID().replaceAll('-', ''),
        text: text!,
        mentions: []
      }
      const attempt = { input, busy: true }
      update(id, attempt)
      try {
        const receipt = await call('groups.send', input)
        if (store.getState().pending.get(id) !== attempt) return
        if (
          receipt.clientMessageId !== input.clientMessageId ||
          receipt.groupId !== input.groupId ||
          receipt.channelId !== input.channelId
        )
          throw offline()
        update(id)
        invalidate()
      } catch (error) {
        if (store.getState().pending.get(id) !== attempt) return
        update(id, { ...attempt, busy: false })
        if (current(view) && (error as { code?: string })?.code === 'access_denied')
          void state().refresh()
      }
    },
    discard(view: GroupView) {
      const id = key(view)
      if (current(view) && !store.getState().pending.get(id)?.busy) update(id)
    }
  }
}
export type ProfileChat = ReturnType<typeof conversation>
/** The Group edits a chat Group client can advertise. Rename, removal, retention, posting and mute it cannot (yet). */
export const CHAT_EDIT_METHODS = [
  'groups.channels.create',
  'groups.channels.update',
  'groups.permissions'
] as const satisfies readonly (keyof GroupsAdapter & GroupMethod)[]
export type ChatEdit = (typeof CHAT_EDIT_METHODS)[number]
// Join request approvals need all three: read, decide, and read back a lost decision.
const APPROVAL_METHODS = ['groups.pending.list', 'groups.pending.decide', 'groups.commands.status'] as const
type ApprovalMethod = (typeof APPROVAL_METHODS)[number]
export type ChatPort = Pick<
  GroupsAdapter,
  'online' | 'subscribe' | 'groups.list' | 'groups.info' | 'groups.channels.info'
> &
  Partial<Pick<GroupsAdapter, ChatEdit | 'groups.invite' | 'join' | ApprovalMethod>> & {
    chat: ProfileChat
    creation?: GroupCreationAdapter
    // Only what the client advertised in its hello (Rule 7). The rest stays absent.
    edits: ReadonlySet<ChatEdit>
  }

// One attachment per window binding. Discovery is lazy, and a failed probe
// leaves local Chats (and older services without these calls) alone.
export function profileGroups(profile: string) {
  let live = true,
    ready = true,
    requested = false,
    probing = false,
    generation = 0
  let notify: (() => void) | undefined
  let first: GroupCalls['groups.list'][1] | undefined
  const current = () => live && state().profile === profile
  async function call<M extends keyof Calls>(
    method: M,
    input: Calls[M][0]
  ): Promise<Calls[M][1]> {
    const token = generation
    if (!current() || !ready) throw offline()
    const result = await window.mousse.platformRequest
      .request<Calls[M][1]>(method, input)
      .catch((error: unknown) => {
        const code = (error as { code?: string })?.code
        if (
          code === 'service_timeout' ||
          code === 'service_connection_lost' ||
          token !== generation
        )
          throw offline()
        throw error
      })
    if (!current() || token !== generation) throw offline()
    return result
  }
  const chat = conversation(call)
  const port: ChatPort = {
    chat,
    online: () => current() && ready,
    subscribe(fn) {
      notify = fn
      return () => {
        notify = undefined
      }
    },
    async 'groups.list'(input) {
      const cached = first
      first = undefined
      return cached ?? call('groups.list', input)
    },
    'groups.info': (input) => call('groups.info', input),
    'groups.channels.info': (input) => call('groups.channels.info', input),
    edits: new Set()
  }
  // Offer exactly what the client advertised. An older client or service (no `groups.capabilities`) offers none.
  function attachCapabilities(capabilities: readonly string[]) {
    const has = (method: string) => capabilities.includes(method)
    const edits = new Set<ChatEdit>(CHAT_EDIT_METHODS.filter(has))
    port.edits = edits
    for (const method of CHAT_EDIT_METHODS)
      if (edits.has(method)) port[method] = ((input: never) => call(method, input)) as never
      else delete port[method]
    if (has('groups.commands.status'))
      port['groups.commands.status'] = (input) => call('groups.commands.status', input)
    else delete port['groups.commands.status']
    // Approvals need the status read too, to settle a lost decision.
    for (const method of ['groups.pending.list', 'groups.pending.decide'] as const)
      if (APPROVAL_METHODS.every(has)) port[method] = ((input: never) => call(method, input)) as never
      else delete port[method]
    if (has('groups.invite')) port['groups.invite'] = (input) => call('groups.invite', input)
    else delete port['groups.invite']
    port.join = CHAT_JOIN_METHODS.every(has) ? chatGroupJoin(`chat:${profile}`, call) : undefined
    if (!port.join) delete port.join
  }
  async function discover() {
    requested = true
    if (probing || !current() || !ready || state().connected) return
    const token = generation
    probing = true
    try {
      const page = await call('groups.list', {})
      if (token !== generation || !current() || state().connected) return
      // Hosted Groups need a helper that serves Plus Spaces: with an older one nothing changes.
      const hosted = await call('groups.hosted.state', {}).catch(() => undefined)
      if (token !== generation || !current() || state().connected) return
      attachCreation(hosted)
      const advertised = await call('groups.capabilities', {}).catch(() => undefined)
      if (token !== generation || !current() || state().connected) return
      attachCapabilities(Array.isArray(advertised?.capabilities) ? advertised.capabilities : [])
      first = page
      await state().connect(profile, port)
    } catch {
      /* No provisioned chat capability. */
    } finally {
      if (token === generation) probing = false
    }
  }
  let hostedKey = ''
  function attachCreation(hosted: HostedGroupsState | undefined) {
    hostedKey = hosted?.available ? hosted.recoveryScope : ''
    port.creation = hosted?.available ? hostedCreation(hosted, call) : undefined
  }
  // The helper can start after this window attached, and a sign-in or sign-out rotates the account scope: read the
  // hosted state again on those signals and reconnect only when it changed, as `connect` rotates `creation`.
  let rereading = false
  async function rehost() {
    if (rereading || !current() || !ready || !requested) return
    rereading = true
    const token = generation
    try {
      const hosted = await call('groups.hosted.state', {}).catch(() => undefined)
      if (token !== generation || !current()) return
      const next = hosted?.available ? hosted.recoveryScope : ''
      if (next === hostedKey) return
      if (state().chat === chat) {
        attachCreation(hosted)
        await state().connect(profile, port)
      } else if (!state().connected && next) void discover()
    } finally {
      rereading = false
    }
  }
  function connection(up: boolean) {
    if (!current()) return
    generation++
    first = undefined
    probing = false
    ready = up
    chat.interrupt()
    if (notify) notify()
    else if (up && requested) void discover()
    if (up && notify) void rehost()
  }
  const { app, chats, netEngine } = window.mousse
  const off = [
    netEngine?.onChanged?.((change) => {
      if (!change.profileId || change.profileId === profile) void rehost()
    }),
    app?.onServiceConnectionChanged?.((s) => connection(s === 'ready')),
    app?.onWindowReconnected?.(() => connection(true)),
    chats?.onGroupsChanged?.((change) => {
      if (!current() || change.profileId !== profile || !notify) return
      if (change.reason === 'send') chat.invalidate()
      else {
        const wasReady = ready
        connection(false)
        ready = wasReady
      }
    })
  ]
  return {
    discover,
    dispose() {
      live = false
      off.forEach((stop) => stop?.())
      if (state().chat === chat) void state().connect(profile, null)
    }
  }
}

export function useProfileGroups(profile: string | null, visible: boolean) {
  const link = useRef<ReturnType<typeof profileGroups> | null>(null)
  useEffect(() => {
    if (!profile) return
    const session = profileGroups(profile)
    link.current = session
    return () => {
      session.dispose()
      link.current = null
    }
  }, [profile])
  useEffect(() => {
    if (visible) void link.current?.discover()
  }, [profile, visible])
}
