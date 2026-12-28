import { useLayoutEffect, useRef, useState } from 'react'
import type { JoinPreview, JoinResult, ReviewedServer } from '../../../shared/groups'
import type { NetEnginePlus, NetEngineStatus } from '../../../shared/netEngine/local'
import { PLUS_CODE_REJECTED } from '../../../shared/netEngine/plusLink'
import { captureChatSelection, useChatsStore } from '../../stores/chatsStore'
import {
  type JoinSession,
  type PendingJoin,
  normalizeName,
  validName,
  useGroupsStore
} from '../../stores/groupsStore'
import { offersHostedGroups, turnNetworkingOnForGroups, useGroupsNetworking } from '../../stores/groupsNetworking'
import { plusAllowed } from '../netEngine/usePlusAccount'
import { bounded, CONFIRM_MS, displayServerHost, TRUST_UNKNOWN, trustRefused } from './groupReview'

type Step = 'paste' | 'review' | 'trust' | 'signIn' | 'name' | 'status' | 'finished'
type Active = () => boolean
const groups = useGroupsStore.getState
const expired = 'This invitation has expired. Ask for a new link.'
const unavailable = 'This invitation is unavailable. Ask for a new link.'
const terminalFailure = (code?: string) => {
  if (code === 'expired' || code === 'invite_expired') return expired
  if (code === 'denied' || code === 'access_denied') return 'Your request to join was denied.'
  if (code === 'forbidden' || code === 'not_allowed' || code === 'permission_denied')
    return 'You are not allowed to join this Group.'
  if (code === 'closed') return 'This invitation was cancelled or denied.'
  if (code === 'existing' || code === 'conflict' || code === 'already_member')
    return "You're already a member of this Group."
  if (code === 'device_existing') return 'This computer already has this Group.'
  if (code === 'device_access_denied') return 'This computer was not added. Make a new device link on your other device.'
  if (code === 'revoked' || code === 'used' || code === 'invite_unavailable') return unavailable
}
const recoverableError = (code?: string) => {
  if (code === 'hosted_unsupported') return 'Mousse Plus Groups need a newer Mousse on this computer.'
  if (code === 'hosted_not_ready')
    return 'Mousse Plus Groups are still getting ready on this computer. Try again in a minute.'
  if (code === 'not_plus') return 'A Mousse Plus plan is needed to join this Group.'
  if (code === 'rate_limited') return 'Too many requests. Wait a moment and try again.'
  if (code === 'trust_failed') return 'Could not verify this server. Check the invitation and try again.'
  if (code === 'unauthorized') return 'Sign in to Mousse Plus to join this Group.'
}
const failure = (code?: string) => terminalFailure(code) ?? recoverableError(code)

function remember(pending: PendingJoin | null) {
  useGroupsStore.setState({ pendingJoin: pending && Object.freeze(pending) })
}

// A confirmed cancellation can outlive the dialog and its wait deadline.
// Only a trusted reattachment preserves the original frozen request.
async function withdraw(port: JoinSession['port'], request: PendingJoin['request']) {
  const result = await port['groups.cancel']({ operationId: request.opId })
  const { join, pendingJoin } = groups()
  if (
    result?.state === 'cancelled' &&
    result.operationId === request.opId &&
    pendingJoin?.request === request &&
    join?.port === port &&
    join.current()
  )
    remember(null)
}

export function useGroupJoin(session: JoinSession, close: () => void, shown: boolean, engine?: NetEngineStatus) {
  const { port } = session
  const pending = useGroupsStore((s) => s.pendingJoin)
  const [step, setStep] = useState<Step>(pending ? 'status' : 'paste')
  const [preview, setPreview] = useState<JoinPreview>()
  // What a server that is new here answered. It is trusted only from the step that shows this.
  const [server, setServer] = useState<ReviewedServer>()
  const signedIn = useGroupsStore((s) => s.creation?.port.signedIn)
  const [waiting, setWaiting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  const draft = useRef<string | undefined>(undefined)
  const networking = useRef<AbortController | undefined>(undefined)
  const link = useRef<NetEnginePlus['link']>(undefined)
  const generation = useRef(0)
  const running = useRef(false)
  const reportingFailure = useRef(false)

  function stopSignIn() {
    link.current = undefined
    delete session.signingIn
    setWaiting(false)
  }
  function release() {
    networking.current?.abort()
    stopSignIn()
    generation.current++
    running.current = false
    if (input.current) input.current.value = ''
    const operationId = draft.current
    draft.current = undefined
    // Before submission this only releases the preview or cancels sign-in.
    // A submitted application survives dismissal until explicitly cancelled.
    if (operationId) void port['groups.cancel']({ operationId }).catch(() => {})
  }
  useLayoutEffect(() => release, [session])
  function dismiss() {
    release()
    close()
  }
  function finishWithError(message: string) {
    reportingFailure.current = true
    setStep('finished')
    setError(message)
    remember(null)
  }
  // A withdrawal started by a previous dialog may settle while this one
  // displays status. Only the mounted dialog may close itself.
  useLayoutEffect(() => {
    if (step === 'status' && !pending && !reportingFailure.current) dismiss()
  }, [step, pending])
  function back(message = '') {
    release()
    setBusy(false)
    setError(message)
    setPreview(undefined)
    setServer(undefined)
    setStep('paste')
  }
  useLayoutEffect(() => {
    if (!preview) return
    const timer = setTimeout(() => back(expired), Math.max(0, preview.expires - Date.now()))
    return () => clearTimeout(timer)
  }, [preview])

  async function run(task: (active: Active) => Promise<void>) {
    if (running.current) return
    const token = ++generation.current
    const current = () =>
      token === generation.current && groups().join === session && session.current()
    if (!current()) return dismiss()
    const ownsRequest = () => !pending || groups().pendingJoin?.request === pending.request
    const active = () =>
      current() && ownsRequest() && (step === 'paste' || (groups().online && session.online()))
    if (!active()) return setError('Reconnect to continue.')
    running.current = true
    setBusy(true)
    setError('')
    try {
      await task(active)
    } catch (error) {
      if (!current() || !ownsRequest()) return
      const code = (error as { code?: string } | null)?.code
      const saved = groups().pendingJoin
      if (saved) {
        const fatal = terminalFailure(code)
        if (fatal) {
          finishWithError(fatal)
          return
        }
        setError(
          recoverableError(code) ??
            ((saved.retryAt ?? 0) > Date.now()
              ? 'Could not check your request yet.'
              : 'Could not confirm your request. Check status before trying again.')
        )
      } else if (step === 'paste' || failure(code)) {
        back(failure(code) ?? 'Enter a valid Group invitation.')
        input.current?.focus()
      } else if (step === 'trust') {
        setServer(undefined)
        setStep('review')
        setError(TRUST_UNKNOWN)
      } else {
        setError(
          step === 'signIn'
            ? 'Sign-in unavailable. Try again.'
            : 'Could not verify this destination. Check the invitation.'
        )
      }
    } finally {
      if (token === generation.current) {
        if (!current()) dismiss()
        else {
          running.current = false
          setBusy(false)
        }
      }
    }
  }

  function protect(invitation: boolean) {
    const field = input.current
    if (!field?.value) throw new Error()
    try {
      // Do not trim or coerce legacy, setup or device inputs. The adapter
      // performs strict decoding and owns all protected input.
      if (
        invitation &&
        (field.value.length > 4096 ||
          !/^(?:(?:mousse:\/\/spaces\/join#)?msj2_|(?:mousse:\/\/spaces\/device#)?msd2_)[A-Za-z0-9_-]+$/.test(field.value))
      )
        throw new Error()
      const handle = port.protectInput(field.value)
      if (!handle) throw new Error()
      return handle
    } finally {
      field.value = ''
    }
  }
  const review = () =>
    void run(async (active) => {
      const sameSelection = captureChatSelection()
      const codeHandle = protect(true)
      const operationId = (draft.current = crypto.randomUUID().replaceAll('-', ''))
      const candidate = await bounded(
        port['groups.connect']({ intent: 'join', locator: 'invitation', operationId, codeHandle })
      )
      if (!active()) return
      if (!sameSelection()) return dismiss()
      // The v2 preview window is (now, now + 24 hours], without clock skew.
      const now = Date.now()
      if (
        typeof candidate.candidateId !== 'string' ||
        !candidate.candidateId ||
        !Number.isSafeInteger(candidate.expires) ||
        candidate.expires > now + 86400000
      )
        throw new Error()
      if (candidate.expires <= now) return back(expired)
      const { candidateId, expires } = candidate
      if (candidate.kind === 'standalone') {
        const host = displayServerHost(candidate.host)
        const { trust } = candidate
        if (!host || !/^[a-f0-9]{64}$/i.test(candidate.fingerprint)) throw new Error()
        if (trust !== undefined && trust !== 'new' && trust !== 'changed') throw new Error()
        setPreview({
          kind: 'standalone',
          candidateId,
          expires,
          host,
          fingerprint: candidate.fingerprint,
          ...(trust && { trust }),
          ...(candidate.device && { device: true as const })
        })
      } else if (
        candidate.kind === 'managed' &&
        !('host' in candidate) &&
        !('fingerprint' in candidate)
      ) {
        setPreview({ kind: 'managed', candidateId, expires })
      } else throw new Error()
      setStep('review')
    })
  const confirm = (how: 'continue' | 'code' | 'resume' | 'trust' = 'continue') =>
    void run(async (active) => {
      const operationId = draft.current
      if (!operationId || !preview || preview.expires <= Date.now()) return back(expired)
      const { candidateId } = preview
      const sameSelection = captureChatSelection()
      const signIn = step === 'signIn' && how !== 'resume'
      const trusting = how === 'trust'
      if (preview.kind === 'standalone' && preview.trust === 'changed') return
      if (trusting && (step !== 'trust' || !server)) return
      if (signIn && preview.kind !== 'managed') throw new Error()
      if (step === 'review' && preview.kind === 'managed' && engine) {
        if (!plusAllowed(engine)) return setError('Mousse Plus Groups are unavailable on this computer.')
        if (!engine.on || !offersHostedGroups(groups().creation)) {
          const controller = new AbortController()
          networking.current = controller
          const ready = await turnNetworkingOnForGroups({ on: engine.on, invitation: controller.signal })
          if (!active()) return
          if (!sameSelection()) return dismiss()
          if (!ready) return setError(useGroupsNetworking.getState().error)
          if (preview.expires <= Date.now()) return back(expired)
        }
      }
      if (how !== 'code' && input.current) input.current.value = ''
      const codeHandle = how === 'code' ? protect(false) : undefined
      if (signIn && signedIn === false) {
        // A pasted code finishes the same link. Keep its identity while the reply is on its way.
        if (codeHandle) {
          link.current ??= engine?.plus?.link
          setWaiting(false)
        } else stopSignIn()
        session.signingIn = () =>
          active() &&
          sameSelection() &&
          useChatsStore.getState().newChatOpen &&
          draft.current === operationId &&
          preview.expires > Date.now() &&
          (!link.current?.expiresAt || link.current.expiresAt * 1000 > Date.now())
      }
      const result = await bounded(
        port['groups.confirm']({
          operationId,
          candidateId,
          ...(signIn
            ? { decision: 'sign_in' as const, ...(codeHandle ? { codeHandle } : {}) }
            : trusting
              ? { decision: 'trust' as const, fingerprint: server!.fingerprint }
              : { decision: 'connect' as const })
        }),
        trusting ? CONFIRM_MS : undefined
      ).catch((error) => {
        if (!active()) return
        if (codeHandle) {
          const cause = error as { code?: string; details?: { reason?: string } } | null
          const reason = cause?.details?.reason ?? cause?.code
          if (reason === 'bad_code' || reason === 'code_rejected') {
            // Only the code failed. The helper keeps polling the browser.
            if (waiting && session.signingIn) setWaiting(true)
            else stopSignIn()
            return setError(PLUS_CODE_REJECTED)
          }
          if (reason === 'no_link') {
            stopSignIn()
            return setError('Sign-in ended. Try again.')
          }
        }
        stopSignIn()
        throw error
      })
      if (!result || !active()) return
      if (!sameSelection()) return dismiss()
      if (result.operationId !== operationId || result.candidateId !== candidateId)
        return back(unavailable)
      if (signIn && session.signingIn && result.state !== 'failed') setWaiting(true)
      else if (result.state === 'sign_in' && !signIn && preview.kind === 'managed') setStep('signIn')
      else if (result.state === 'trust' && step === 'review' && preview.kind === 'standalone' && preview.trust === 'new') {
        // The adapter compared it already. What is shown to be trusted is still only what the invitation named.
        if (result.server.fingerprint !== preview.fingerprint || displayServerHost(result.server.host) !== preview.host)
          return back(trustRefused('trust_failed'))
        setServer(result.server)
        setStep('trust')
      } else if (result.state === 'ready' && preview.kind === 'standalone' && preview.device) {
        // It adds this computer to somebody who has a name already.
        await apply({ opId: operationId, candidateId, displayName: '' }, preview, active)
      } else if (result.state === 'ready') setStep('name')
      else if (result.state === 'failed' && preview.kind === 'standalone' && preview.trust === 'new') {
        const { errorCode } = result
        const words = trustRefused(errorCode)
        // The invitation is still good: the server can be asked again. Each review is good for one attempt.
        if (words && errorCode !== 'changed' && errorCode !== 'trust_failed') {
          setServer(undefined)
          setStep('review')
          setError(words)
        } else back(words ?? failure(errorCode) ?? unavailable)
      }
      else if (result.state === 'failed' && preview.kind === 'managed' && !terminalFailure(result.errorCode)) {
        stopSignIn()
        setStep('review')
        setError(recoverableError(result.errorCode) ?? 'Could not reach Mousse Plus. Try again.')
      } else back(result.state === 'failed' ? failure(result.errorCode) ?? unavailable : unavailable)
    })

  // Validate before run() retires the callback following the current browser sign-in.
  function submitCode() {
    if (!input.current?.value.trim()) {
      input.current?.focus()
      return setError('Paste the code from the Mousse ID page.')
    }
    confirm('code')
  }

  // Losing or replacing this browser request must not make a later, unrelated sign-in continue it.
  useLayoutEffect(() => {
    if (!session.signingIn || !engine) return
    const plus = engine.plus
    const next = plus?.link
    const previous = link.current
    if (next && !previous) link.current = next
    const replaced = previous && next && (next.browserUrl !== previous.browserUrl || next.userCode !== previous.userCode)
    // Until this link appears, an unlinked status still describes the previous attempt.
    if (!engine.on || replaced || (previous && plus?.state === 'unlinked')) {
      stopSignIn()
      generation.current++
      running.current = false
      setBusy(false)
      setError('Sign-in ended. Try again.')
    } else if (next && plus?.codeRejected) setError(PLUS_CODE_REJECTED)
  }, [engine])

  // The account event can precede the reply or come minutes later. Once both arrive, recheck the
  // same candidate with the linked adapter. Only the person can submit it.
  useLayoutEffect(() => {
    if (!session.signingIn) return
    if (!shown) return back()
    if (!waiting || !signedIn) return
    const current = session.signingIn()
    stopSignIn()
    if (!current) return dismiss()
    confirm('resume')
  }, [shown, waiting, signedIn])

  // Dismissing the dialog retires its UI callbacks. A server wait still
  // applies to this request and action until its deadline or a session change.
  function recordWait(
    request: PendingJoin['request'],
    action: 'retryAt' | 'cancelRetryAt',
    error: unknown
  ) {
    const delay = (error as { retryAfterMs?: number } | null)?.retryAfterMs
    const saved = groups().pendingJoin
    if (
      typeof delay !== 'number' ||
      !Number.isFinite(delay) ||
      delay <= 0 ||
      groups().join !== session ||
      !session.current() ||
      !saved ||
      saved.request !== request
    )
      return
    const until = Date.now() + Math.ceil(delay)
    if (until > (saved[action] ?? 0)) remember({ ...saved, [action]: until })
  }

  async function reconcile(saved: PendingJoin, send: boolean, active: Active) {
    const { request } = saved
    const { opId: operationId, candidateId } = request
    const sameSelection = captureChatSelection()
    let result: JoinResult
    try {
      result = await bounded(
        send ? port['groups.join'](request) : port['groups.status']({ operationId, candidateId })
      )
    } catch (error) {
      recordWait(request, 'retryAt', error)
      // The client cannot tell whether the request reached the server. It is never a reason to send it again:
      // the person can check again or withdraw it.
      const now = groups().pendingJoin
      if ((error as { code?: string } | null)?.code === 'uncertain' && active() && now?.request === request) {
        remember({ ...now, uncertain: true, retry: false })
        return
      }
      throw error
    }
    if (groups().pendingJoin?.request === request && groups().pendingJoin?.uncertain)
      remember({ ...groups().pendingJoin!, uncertain: false })
    const current = groups().pendingJoin
    if (!active() || !sameSelection() || !current || current.request !== request) return
    if (result.operationId !== operationId || result.candidateId !== candidateId) throw new Error()
    switch (result.state) {
      case 'cancelled':
        remember(null)
        dismiss()
        return
      case 'failed':
        finishWithError(failure(result.errorCode) ?? unavailable)
        return
      case 'pending':
        if (
          typeof result.comparison !== 'string' ||
          !/^[a-f0-9]{12,64}$/i.test(result.comparison) ||
          !Number.isSafeInteger(result.expires) ||
          // A device link only names where to ask. The request has its own time, and one that ran out is asked again.
          (saved.device
            ? result.expires <= Date.now() || result.expires > Date.now() + 86400000 ||
              (saved.comparison && saved.expires > Date.now() && result.comparison !== saved.comparison)
            : result.expires > saved.expires || (saved.comparison && result.comparison !== saved.comparison))
        )
          throw new Error()
        remember({
          ...current,
          withdrawalUnconfirmed: false,
          expires: result.expires,
          comparison: result.comparison
        })
        return
      case 'retry':
        // The server no longer holds the request (a lost pending ID past its proof window), even if a code was
        // shown. After an unconfirmed withdrawal an approval may have won, so that answer is still contradictory.
        if (current.comparison && current.withdrawalUnconfirmed) throw new Error()
        if (current.withdrawalUnconfirmed) {
          // Status proved there is nothing left to withdraw, even after expiry.
          remember(null)
          dismiss()
          return
        }
        if (saved.expires <= Date.now()) {
          finishWithError(expired)
        } else remember({ ...current, retry: true, comparison: undefined, uncertain: false })
        return
      case 'joined':
      case 'existing': {
        if (typeof result.memberId !== 'string' || !result.memberId || !result.groupId)
          throw new Error()
        let verifying = true
        const opened = await bounded(
          useChatsStore
            .getState()
            .openGroupReceipt(
              result.groupId,
              result.channelId,
              () => verifying && active(),
              result.memberId
            )
        )
          .catch(() => false)
          .finally(() => {
            verifying = false
          })
        if (!active()) return
        if (!opened) throw new Error()
        remember(null)
        dismiss()
        return
      }
      default:
        throw new Error()
    }
  }
  async function apply(asked: PendingJoin['request'], shown: JoinPreview, active: Active) {
    const saved = {
      request: Object.freeze(asked),
      expires: shown.expires,
      ...(shown.kind === 'standalone' && shown.device && { device: true as const })
    }
    draft.current = undefined
    remember(saved)
    setPreview(undefined)
    setServer(undefined)
    setStep('status')
    await reconcile(saved, true, active)
  }
  const join = (name: string) =>
    void run(async (active) => {
      const opId = draft.current
      if (!opId || !preview || groups().pendingJoin || !validName(name, false)) return
      if (preview.expires <= Date.now()) return back(expired)
      await apply({ opId, candidateId: preview.candidateId, displayName: normalizeName(name) }, preview, active)
    })
  const check = () =>
    void run(async (active) => {
      if (!pending || pending !== groups().pendingJoin || (pending.retryAt ?? 0) > Date.now())
        return
      const send = !!pending.retry && !pending.withdrawalUnconfirmed && pending.expires > Date.now()
      const saved = { ...pending, retry: false, retryAt: undefined }
      remember(saved)
      await reconcile(saved, send, active)
    })
  const cancel = () =>
    void run(async () => {
      if (!pending || pending !== groups().pendingJoin || (pending.cancelRetryAt ?? 0) > Date.now())
        return
      // Approval may have won. Only an acknowledgement for this withdrawal
      // can settle it here. A failed cancellation is never a denial of entry.
      remember({ ...pending, retry: false, withdrawalUnconfirmed: true, cancelRetryAt: undefined })
      try {
        await bounded(withdraw(port, pending.request))
      } catch (error) {
        recordWait(pending.request, 'cancelRetryAt', error)
        // The client lost track of the request: nothing was withdrawn, and it may still be waiting.
        const now = groups().pendingJoin
        if ((error as { code?: string } | null)?.code === 'uncertain' && now?.request === pending.request)
          remember({ ...now, uncertain: true, withdrawalUnconfirmed: false })
      }
    })
  return {
    step,
    busy,
    waiting,
    error,
    input,
    pending,
    preview,
    server,
    dismiss,
    back,
    review,
    confirm,
    submitCode,
    join,
    check,
    cancel
  }
}
