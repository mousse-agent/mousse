import { bounded, displayServerHost } from './groupReview'
import { useLayoutEffect, useRef, useState } from 'react'
import type { GroupCreateRequest, ServerCandidate } from '../../../shared/groups'
import { captureChatSelection, useChatsStore } from '../../stores/chatsStore'
import { type CreationSession, useGroupsStore } from '../../stores/groupsStore'

type Step = 'draft' | 'link' | 'review' | 'signIn' | 'check' | 'consent' | 'finished'
type Active = () => boolean
const groups = useGroupsStore.getState
const id = () => crypto.randomUUID().replaceAll('-', '')
const failure = (code?: string) =>
  code === 'expired' ? 'Setup expired. You can create a new Group.'
  : code === 'cancelled' ? 'Group creation cancelled.'
  : code === 'limit' || code === 'group_limit'
    ? 'Group limit reached'
    : code === 'hosted_unsupported'
      ? 'Mousse Plus Groups need a newer Mousse on this computer.'
      : code === 'hosted_not_ready'
        ? 'Mousse Plus Groups are still getting ready on this computer. Try again in a minute.'
        : 'Could not create this Group. Try again.'

const stillCreating = 'Your Group is still being set up. Check status again in a minute.'

export function useGroupCreation(session: CreationSession, close: () => void) {
  const { port } = session
  const [step, setStep] = useState<Step>(() => (groups().pendingCreation ? 'check' : 'draft'))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [candidate, setCandidate] = useState<ServerCandidate>()
  const [server, setServer] = useState<{ host: string; serverHandle: string }>()
  const [draft, setDraft] = useState<GroupCreateRequest>()
  const input = useRef<HTMLInputElement>(null)
  // The setup code, kept apart from the link field; both go to the client together, once.
  const codeInput = useRef<HTMLInputElement>(null)
  const offerInvite = useRef<(() => void) | undefined>(undefined)
  const preparing = useRef<string | undefined>(undefined)
  const generation = useRef(0)
  const running = useRef(false)

  function cancel() {
    generation.current++
    running.current = false
    if (input.current) input.current.value = ''
    if (codeInput.current) codeInput.current.value = ''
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
  // The client reads the setup link and its code as one value, separated by a space.
  function takeLink() {
    const code = codeInput.current
    if (code && !code.value.trim()) {
      code.focus()
      throw new Error()
    }
    const value = code?.value.trim()
    if (code) code.value = ''
    const field = input.current
    if (value && field?.value.trim()) field.value = `${field.value.trim()} ${value}`
    return takeInput()
  }
  const discover = () =>
    void run(async (active) => {
      const result = await bounded(
        port['groups.connect']({
          intent: 'create',
          locator: 'server_link',
          codeHandle: takeLink()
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
    void run(async (active) => {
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
      if (result.state === 'failed') {
        // A finish already sent may still commit for up to 11 minutes: the client keeps the claim, and Connect
        // again resumes it. Anything else needs a new link or code.
        if (result.errorCode === 'pairing_pending') {
          setError('Your server is still finishing pairing. Try Connect again in a few minutes.')
          return
        }
        preparing.current = undefined
        setCandidate(undefined)
        setStep('link')
        setError(
          result.errorCode === 'pairing_failed'
            ? 'The setup code was not accepted. Check it and try again.'
            : 'Could not pair with this server. Check the link and try again.'
        )
        return
      }
      if (result.state !== 'ready' || !result.serverHandle) throw new Error()
      preparing.current = undefined
      setServer({ host: candidate.host, serverHandle: result.serverHandle })
      setCandidate(undefined)
      setStep('draft')
    })

  /**
   * Creating waits for the service's own answer, not a fixed few seconds: the service bounds each step of a hosted
   * setup (the Group client, Plus and the node), and a first hosted Group can take longer than other calls. When that
   * answer is lost or late, what this computer saved says whether the Group exists, before anyone is told to check.
   */
  async function creating(request: GroupCreateRequest) {
    try {
      return await port['groups.create'](request)
    } catch (error) {
      const saved = await bounded(port['groups.status']({ operationId: request.opId })).catch(() => undefined)
      if (saved?.state === 'created' || saved?.state === 'failed') return saved
      throw error
    }
  }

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
      : await creating(request)
    // A newer chat choice leaves the operation available for an explicit check.
    if (!active() || !sameSelection()) return
    if (check && result.state === 'retry') {
      result = await creating(request)
      if (!active() || !sameSelection()) return
    }
    if (result.state === 'failed') {
      useGroupsStore.setState({ pendingCreation: null })
      setStep('finished')
      setError(failure(result.errorCode))
      return
    }
    if (result.state !== 'created') {
      setError(stillCreating)
      return
    }
    // One deadline covers the list and both details. The dialog stays live
    // for Check status, but the expired read can no longer commit navigation.
    let verifying = true
    const opened = await bounded(
      useChatsStore
        .getState()
        .openGroupReceipt(result.groupId, result.channelId, () => verifying && active())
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
    void run(async (active) => {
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
  const cancelCreation = () => void run(async (active) => {
    const pending = groups().pendingCreation
    if (pending?.request.target !== 'hosted') return
    const result = await bounded(port['groups.cancel']({operationId: pending.request.opId}))
    if (!active()) return
    if (result.state === 'active') return submit(pending.request,active,captureChatSelection(),true)
    if (result.state === 'cancelling') {
      setError('Cancellation requested. Check status to confirm.')
      return
    }
    useGroupsStore.setState({ pendingCreation: null })
    dismiss()
  })
  const check = () =>
    void run(async (active) => {
      const pending = groups().pendingCreation
      if (pending) await submit(pending.request, active, captureChatSelection(), true)
    })
  const addAgents = () =>
    void run(async (active) => {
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
    codeInput,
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
    cancelCreation,
    addAgents
  }
}
