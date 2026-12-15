import { useLayoutEffect, useRef, useState } from 'react'
import type { GroupCreateRequest, ServerCandidate } from '../../../shared/groups'
import { captureChatSelection, useChatsStore } from '../../stores/chatsStore'
import { type CreationSession, useGroupsStore } from '../../stores/groupsStore'

type Step = 'draft' | 'link' | 'review' | 'signIn' | 'check' | 'consent' | 'finished'
type Active = () => boolean
const groups = useGroupsStore.getState
const id = () => crypto.randomUUID().replaceAll('-', '')
const failure = (code?: string) =>
  code === 'limit' || code === 'group_limit'
    ? 'Group limit reached'
    : 'Could not create this Group. Try again.'

// Only normalize bracketed IPv6. Preserve explicit ports, including :443,
// and reject alternate numeric host spellings that the URL parser rewrites.
function displayServerHost(host: string) {
  if (typeof host !== 'string' || host.length > 259) return
  const match = /^(\[[0-9a-f:]+\]|[a-z0-9.-]+)(:[1-9]\d{0,4})?$/i.exec(host)
  if (!match) return
  try {
    const { hostname } = new URL('https://' + host)
    if (host.startsWith('[')) return hostname + (match[2] ?? '')
    return hostname === match[1].toLowerCase() ? host : undefined
  } catch {
    return
  }
}

async function bounded<T>(reply: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      reply,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error()), 10000)
      })
    ])
  } finally {
    clearTimeout(timer)
  }
}

export function useGroupCreation(session: CreationSession, close: () => void) {
  const { port } = session
  const [step, setStep] = useState<Step>(() => (groups().pendingCreation ? 'check' : 'draft'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [candidate, setCandidate] = useState<ServerCandidate>()
  const [server, setServer] = useState<{ host: string; serverHandle: string }>()
  const [draft, setDraft] = useState<GroupCreateRequest>()
  const input = useRef<HTMLInputElement>(null)
  const offerInvite = useRef<(() => void) | undefined>(undefined)
  const preparing = useRef<string | undefined>(undefined)
  const generation = useRef(0)
  const running = useRef(false)

  function cancel() {
    generation.current++
    running.current = false
    if (input.current) input.current.value = ''
    const operationId = preparing.current
    preparing.current = undefined
    if (operationId) void port['groups.cancel']({ operationId }).catch(() => {})
  }
  useLayoutEffect(() => cancel, [session])
  function dismiss() {
    cancel()
    close()
  }
  function finish() {
    const offer = offerInvite.current
    dismiss()
    offer?.()
  }
  function back() {
    cancel()
    setCandidate(undefined)
    setBusy(false)
    setError('')
    setStep(step === 'review' ? 'link' : 'draft')
  }

  async function run(task: (active: Active) => Promise<void>) {
    if (running.current) return
    const token = ++generation.current
    const active = () =>
      generation.current === token &&
      groups().creation === session &&
      port.recoveryScope === session.scope &&
      useChatsStore.getState().newChatOpen &&
      useChatsStore.getState().newChatKind === 'createGroup'
    if (!active()) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      await task(active)
    } catch {
      if (active() && step === 'draft' && !server && !groups().pendingCreation) {
        cancel()
        setBusy(false)
        setError('Could not prepare your Group. Try again.')
        return
      }
      if (active())
        setError(
          groups().pendingCreation
            ? 'Check the status of your Group before trying again.'
            : step === 'link' || step === 'review'
              ? 'Could not verify this server. Check the link and try again.'
              : step === 'signIn'
                ? 'Sign-in unavailable. Try again.'
                : 'Could not complete this step. Try again.'
        )
    } finally {
      if (active()) {
        running.current = false
        setBusy(false)
      }
    }
  }

  function takeInput() {
    const field = input.current
    if (!field?.value.trim()) {
      field?.focus()
      throw new Error()
    }
    try {
      const handle = port.protectInput(field.value.trim())
      if (!handle) throw new Error()
      return handle
    } finally {
      field.value = ''
    }
  }
  const discover = () =>
    run(async (active) => {
      const result = await bounded(
        port['groups.connect']({
          intent: 'create',
          locator: 'server_link',
          codeHandle: takeInput()
        })
      )
      if (!active()) return
      const host = displayServerHost(result.host)
      if (
        result.trust !== 'verified' ||
        !result.candidateId ||
        !host ||
        !result.fingerprint?.trim() ||
        !Array.isArray(result.capabilities) ||
        !result.capabilities.includes('create')
      ) {
        setError('Use a verified server link with permission to create Groups.')
        return
      }
      setCandidate({ ...result, host })
      setStep('review')
    })
  const confirm = () =>
    run(async (active) => {
      if (!candidate) return
      const operationId = (preparing.current ??= id())
      const result = await bounded(
        port['groups.confirm']({
          operationId,
          candidateId: candidate.candidateId,
          decision: 'connect'
        })
      )
      if (!active()) return
      if (result.state !== 'ready' || !result.serverHandle) throw new Error()
      preparing.current = undefined
      setServer({ host: candidate.host, serverHandle: result.serverHandle })
      setCandidate(undefined)
      setStep('draft')
    })

  async function submit(
    request: GroupCreateRequest,
    active: Active,
    sameSelection: Active,
    check = false
  ) {
    if (!check) {
      // From here on, closing only dismisses progress. A new dialog must
      // reconcile this exact request before it can start another one.
      preparing.current = undefined
      useGroupsStore.setState({ pendingCreation: { request, host: server?.host } })
      setStep('check')
    }
    let result = check
      ? await bounded(port['groups.status']({ operationId: request.opId }))
      : await bounded(port['groups.create'](request))
    // A newer chat choice leaves the operation available for an explicit check.
    if (!active() || !sameSelection()) return
    if (check && result.state === 'retry') {
      result = await bounded(port['groups.create'](request))
      if (!active() || !sameSelection()) return
    }
    if (result.state === 'failed') {
      useGroupsStore.setState({ pendingCreation: null })
      setStep('finished')
      setError(failure(result.errorCode))
      return
    }
    if (result.state !== 'created') return
    // One deadline covers the list and both details. The dialog stays live
    // for Check status, but the expired read can no longer commit navigation.
    let verifying = true
    const opened = await bounded(
      useChatsStore
        .getState()
        .openCreatedGroup(result.groupId, result.channelId, () => verifying && active())
    ).finally(() => {
      verifying = false
    })
    if (!active()) return
    if (!opened) {
      setError('Your Group is not available yet. Check again to open it.')
      return
    }
    useGroupsStore.setState({ pendingCreation: null })
    const { target, invitations } = groups()
    if (invitations && target?.groupId === result.groupId) {
      const selected = captureChatSelection()
      offerInvite.current = () => {
        const state = groups()
        if (
          selected() &&
          state.target === target &&
          state.view &&
          state.invitations === invitations &&
          invitations.allowed(state.view)
        )
          state.show('invite')
      }
    }
    if (request.agentIds?.length) {
      setDraft(request)
      setStep('consent')
    } else finish()
  }

  const create = (choices: Pick<GroupCreateRequest, 'name' | 'agentIds' | 'projectId'>) =>
    run(async (active) => {
      if (groups().pendingCreation) return
      const sameSelection = captureChatSelection()
      const opId = (preparing.current ??= id())
      const request: GroupCreateRequest = {
        ...choices,
        opId,
        displayName: port.displayName,
        target: server ? { serverHandle: server.serverHandle } : 'hosted'
      }
      if (!server) {
        const result = await bounded(port['groups.prepare']({ draftId: opId, target: 'hosted' }))
        if (!active()) return
        if (result.state === 'sign_in') {
          setDraft(request)
          setStep('signIn')
          return
        }
        if (result.state !== 'ready') {
          cancel()
          setBusy(false)
          setError(failure(result.errorCode))
          return
        }
      }
      await submit(request, active, sameSelection)
    })
  const signIn = (paste: boolean) =>
    run(async (active) => {
      if (!draft || draft.target !== 'hosted') return
      const sameSelection = captureChatSelection()
      if (!paste && input.current) input.current.value = ''
      const result = await bounded(
        port['groups.confirm']({
          operationId: draft.opId,
          decision: 'sign_in',
          ...(paste ? { codeHandle: takeInput() } : {})
        })
      )
      if (!active()) return
      if (result.state !== 'ready' || result.serverHandle) throw new Error()
      await submit(draft, active, sameSelection)
    })
  const check = () =>
    run(async (active) => {
      const pending = groups().pendingCreation
      if (pending) await submit(pending.request, active, captureChatSelection(), true)
    })
  const addAgents = () =>
    run(async (active) => {
      if (!draft?.agentIds?.length) return
      const result = await bounded(
        port['groups.confirm']({ operationId: draft.opId, decision: 'add_agents' })
      )
      if (!active()) return
      if (result.state !== 'ready') {
        setError('Your Group is ready. Could not add agents.')
        return
      }
      if (!offerInvite.current) {
        void groups().refresh()
        dismiss()
        return
      }
      // The consent write already succeeded. A stalled roster refresh must not
      // prompt another write or offer an invite against the previous snapshot.
      await bounded(groups().refresh()).catch(() => undefined)
      if (active()) finish()
    })
  function chooseServer() {
    cancel()
    setError('')
    setStep('link')
  }
  return {
    step,
    busy,
    error,
    server,
    candidate,
    input,
    draft,
    dismiss,
    finish,
    back,
    chooseServer,
    discover,
    confirm,
    create,
    signIn,
    check,
    addAgents
  }
}
