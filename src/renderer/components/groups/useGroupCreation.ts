import { bounded, CONFIRM_MS, displayServerHost, TRUST_UNKNOWN, trustRefused } from './groupReview'
import { useLayoutEffect, useRef, useState } from 'react'
import type { GroupCreateRequest, ReviewedServer, ServerCandidate } from '../../../shared/groups'
import { createAfterSignIn, startGroup } from '../../stores/groupCreations'
import { useChatsStore } from '../../stores/chatsStore'
import { type CreationSession, useGroupsStore } from '../../stores/groupsStore'

type Step = 'draft' | 'link' | 'review' | 'trust' | 'signIn'
type Active = () => boolean
const groups = useGroupsStore.getState
const id = () => crypto.randomUUID().replaceAll('-', '')

/** `own`: only a server of the person's own is asked for, from the first step. */
export function useGroupCreation(session: CreationSession, close: () => void, own = false) {
  const { port } = session
  const [step, setStep] = useState<Step>(own ? 'link' : 'draft')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [candidate, setCandidate] = useState<ServerCandidate>()
  // What a server that is new here answered. It is trusted only from the step that shows this.
  const [asked, setAsked] = useState<ReviewedServer>()
  const [server, setServer] = useState<{ host: string; serverHandle: string }>()
  const [draft, setDraft] = useState<GroupCreateRequest>()
  const input = useRef<HTMLInputElement>(null)
  // The setup code, kept apart from the link field; both go to the client together, once.
  const codeInput = useRef<HTMLInputElement>(null)
  const preparing = useRef<string | undefined>(undefined)
  const generation = useRef(0)
  const running = useRef(false)
  const submitted = useRef(false)

  function cancel() {
    generation.current++
    running.current = false
    if (input.current) input.current.value = ''
    if (codeInput.current) codeInput.current.value = ''
    const operationId = preparing.current
    preparing.current = undefined
    createAfterSignIn(null)
    if (operationId) void port['groups.cancel']({ operationId }).catch(() => {})
  }
  useLayoutEffect(() => cancel, [session])
  function dismiss() {
    cancel()
    close()
  }
  function back() {
    cancel()
    setCandidate(undefined)
    setAsked(undefined)
    setBusy(false)
    setError('')
    setStep(step === 'review' || step === 'trust' ? 'link' : 'draft')
  }

  async function run(task: (active: Active) => Promise<void>) {
    if (running.current) return
    const token = ++generation.current
    const active = () =>
      generation.current === token &&
      groups().creation === session &&
      port.recoveryScope === session.scope &&
      useChatsStore.getState().newChatOpen
    if (!active()) return
    running.current = true
    setBusy(true)
    setError('')
    try {
      await task(active)
    } catch {
      if (active() && step === 'trust') {
        setAsked(undefined)
        setStep('review')
        setError(TRUST_UNKNOWN)
      } else if (active())
        setError(
          step === 'link' || step === 'review'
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
      if (result.trust === 'changed') return setError(trustRefused('changed')!)
      if (
        (result.trust !== 'verified' && result.trust !== 'new') ||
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
  const confirm = (trusting = false) =>
    void run(async (active) => {
      if (!candidate || (trusting && (step !== 'trust' || !asked))) return
      const operationId = (preparing.current ??= id())
      const result = await bounded(
        port['groups.confirm']({
          operationId,
          candidateId: candidate.candidateId,
          ...(trusting ? { decision: 'trust' as const, fingerprint: asked!.fingerprint } : { decision: 'connect' as const })
        }),
        trusting ? CONFIRM_MS : undefined
      )
      if (!active()) return
      if (result.state === 'trust') {
        const { server: answered } = result
        if (candidate.trust !== 'new' || answered.fingerprint !== candidate.fingerprint || displayServerHost(answered.host) !== candidate.host)
          throw new Error()
        setAsked(answered)
        setStep('trust')
        return
      }
      if (result.state === 'failed') {
        const refused = candidate.trust === 'new' ? trustRefused(result.errorCode) : undefined
        // The setup code is still unused, so the server can be asked again. Each review is good for one attempt.
        if (refused && result.errorCode !== 'changed' && result.errorCode !== 'trust_failed') {
          setAsked(undefined)
          setStep('review')
          return setError(refused)
        }
        // A finish already sent may still commit for up to 11 minutes: the client keeps the claim, and Connect
        // again resumes it. Anything else needs a new link or code.
        if (result.errorCode === 'pairing_pending') {
          setStep('review')
          setError('Your server is still finishing pairing. Try Connect again in a few minutes.')
          return
        }
        preparing.current = undefined
        setCandidate(undefined)
        setAsked(undefined)
        setStep('link')
        setError(
          refused ??
          (result.errorCode === 'pairing_failed'
            ? 'The setup code was not accepted. Check it and try again.'
            : 'Could not pair with this server. Check the link and try again.')
        )
        return
      }
      if (result.state !== 'ready' || !result.serverHandle) throw new Error()
      preparing.current = undefined
      setServer({ host: candidate.host, serverHandle: result.serverHandle })
      setCandidate(undefined)
      setAsked(undefined)
      setStep('draft')
    })

  /** The dialog is done as soon as the choices are valid: the Group is listed and open while it is set up. */
  function submit(request: GroupCreateRequest) {
    preparing.current = undefined
    dismiss()
    startGroup(request, server?.host)
  }

  function create(choices: Pick<GroupCreateRequest, 'name' | 'projectId'>) {
    // A second press can come before the dialog is gone.
    if (submitted.current || running.current || groups().creation !== session) return
    const request: GroupCreateRequest = {
      ...choices,
      opId: (preparing.current ??= id()),
      displayName: port.displayName,
      target: server ? { serverHandle: server.serverHandle } : 'hosted'
    }
    if (!server && port.signedIn === false) {
      setDraft(request)
      setStep('signIn')
      return
    }
    submitted.current = true
    submit(request)
  }
  const signIn = (paste: boolean) =>
    void run(async (active) => {
      if (!draft) return
      if (!paste && input.current) input.current.value = ''
      const codeHandle = paste ? takeInput() : undefined
      // The new account replaces this dialog's session, maybe before the answer below: the Group starts with it.
      createAfterSignIn(draft)
      const result = await bounded(
        port['groups.confirm']({
          operationId: draft.opId,
          decision: 'sign_in',
          ...(codeHandle ? { codeHandle } : {})
        })
      )
      if (!active()) return
      if (result.state !== 'ready' || result.serverHandle) throw new Error()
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
    asked,
    input,
    codeInput,
    back,
    chooseServer,
    discover,
    confirm,
    create,
    signIn
  }
}
