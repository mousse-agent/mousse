/**
 * Sign in with Google for an extension on another computer, in the browser here. Google sends the browser back to
 * 127.0.0.1, which is this computer: it listens for that answer, and the other computer, where the account is kept, does
 * the rest (`ExtensionAccounts`): it makes the consent address and the PKCE verifier, trades the code and saves the
 * account. Nothing of a sign-in is kept here.
 */
import { randomBytes } from 'node:crypto'
import { ExtensionAccountError, listenForGoogle, NO_ANSWER_MESSAGE, SIGN_IN_TIMEOUT_MS } from '../../extensions/extensionAccounts'
import { DomainRpcError } from '../../protocol/domainRegistry'
import type { NodeId } from '../../../shared/net'

/** Calls the other computer with one of its routed rows. */
type Call = (method: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>

interface Attempt {
  attemptId: string
  controller: AbortController
  /** What the browser brings back, once this computer listens for it. */
  code?: Promise<string>
  close(): void
}

export const SIGN_IN_STARTS = 'extensions.accounts.startGoogleSignIn'
/** Waits on this computer for the browser, so it is no row; its answer goes on as `extensions.accounts.answerGoogleSignIn`. */
export const SIGN_IN_FINISHES = 'extensions.accounts.finishGoogleSignIn'
export const SIGN_IN_ANSWERS = 'extensions.accounts.answerGoogleSignIn'
export const SIGN_IN_CANCELS = 'extensions.accounts.cancelConnect'

export class RemoteGoogleSignIns {
  /** At most one for an extension of a computer, as on the computer itself. */
  private readonly attempts = new Map<string, Attempt>()

  constructor(private readonly timeoutMs = SIGN_IN_TIMEOUT_MS) {}

  /** `lifetime`: the window that asked; the sign-in ends with it. */
  async start(node: NodeId, params: Record<string, unknown>, call: Call, lifetime?: AbortSignal): Promise<unknown> {
    const key = keyOf(node, params)
    this.end(key, CANCELLED())
    const { extensionId, attemptId } = params
    const controller = new AbortController()
    const { signal } = controller
    // Known from here on, so a cancel or a second start that comes before the listener is up still ends this one.
    const attempt: Attempt = { attemptId: String(attemptId), controller, close: () => undefined }
    this.attempts.set(key, attempt)
    const stop = (reason: ExtensionAccountError): void => {
      if (signal.aborted || this.attempts.get(key) !== attempt) return
      controller.abort(reason)
      void call(SIGN_IN_CANCELS, { extensionId, attemptId }).catch(() => undefined)
    }
    const onGone = (): void => stop(CANCELLED())
    lifetime?.addEventListener('abort', onGone, { once: true })
    attempt.close = () => lifetime?.removeEventListener('abort', onGone)
    try {
      if (lifetime?.aborted) throw CANCELLED()
      const state = randomBytes(32).toString('base64url')
      const listener = await listenForGoogle(state, signal)
      const timer = setTimeout(() => stop(new ExtensionAccountError('timed_out', NO_ANSWER_MESSAGE)), this.timeoutMs)
      attempt.code = listener.code
      attempt.close = () => {
        clearTimeout(timer)
        lifetime?.removeEventListener('abort', onGone)
        listener.close()
      }
      const answer = await call(SIGN_IN_STARTS, { ...params, callback: { port: listener.port, state } }, signal)
      signal.throwIfAborted()
      return answer
    } catch (error) {
      attempt.close()
      if (this.attempts.get(key) === attempt) this.end(key)
      throw refusalOf(signal.aborted ? signal.reason : error)
    }
  }

  async finish(node: NodeId, params: Record<string, unknown>, call: Call): Promise<unknown> {
    const key = keyOf(node, params)
    const attempt = this.attempts.get(key)
    if (!attempt?.code || attempt.attemptId !== params.attemptId) throw new DomainRpcError('sign_in_not_running', 'This sign-in has ended. Start it again.')
    const { extensionId, attemptId } = params
    try {
      const code = await attempt.code.catch((error: unknown) => {
        void call(SIGN_IN_CANCELS, { extensionId, attemptId }).catch(() => undefined)
        throw refusalOf(error)
      })
      return await call(SIGN_IN_ANSWERS, { ...params, code })
    } finally {
      if (this.attempts.get(key) === attempt) this.end(key)
    }
  }

  /** The person closed the dialog: stops listening. The computer that keeps the account is told by the call itself. */
  cancel(node: NodeId, params: Record<string, unknown>): void {
    const key = keyOf(node, params)
    if (this.attempts.get(key)?.attemptId === params.attemptId) this.end(key, CANCELLED())
  }

  dispose(): void {
    for (const key of [...this.attempts.keys()]) this.end(key, CANCELLED())
  }

  private end(key: string, reason?: ExtensionAccountError): void {
    const attempt = this.attempts.get(key)
    if (!attempt) return
    this.attempts.delete(key)
    if (reason) attempt.controller.abort(reason)
    attempt.close()
  }
}

const keyOf = (node: NodeId, params: Record<string, unknown>): string => `${node} ${String(params.extensionId)}`
const refusalOf = (error: unknown): unknown => (error instanceof ExtensionAccountError ? new DomainRpcError(error.code, error.message) : error)
const CANCELLED = (): ExtensionAccountError => new ExtensionAccountError('cancelled', 'Sign-in was cancelled.')
