import { useEffect, useRef, useState } from 'react'
import type { SignInPrompt, SignInResponse } from '../../../shared/harness/types'
import { endsOnLoopback } from '../../../shared/providerAuth'
import { Check, Copy, ExternalLink, Loader2 } from '../../lib/icons'
import { useProviderSnapshotsStore } from '../../lib/providerSnapshots'
import { useProvidersComputer } from '../../lib/providersComputer'
import { Modal } from '../ui/Modal'
import { showToast } from '../ui/Toast'
import { errorText } from './parts'

/** Whole seconds since `active` turned true, counted each second while it stays true; 0 otherwise. */
function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    setSeconds(0)
    if (!active) return
    const started = Date.now()
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000)
    return () => clearInterval(timer)
  }, [active])
  return seconds
}

/** The pasted-address fallback shows only while the sign-in says it accepts one. */
export function offersRedirectPaste(prompt: SignInPrompt): boolean {
  return prompt.type === 'auth_url' && prompt.acceptsRedirectPaste === true
}

/**
 * A browser sign-in of another computer whose page returns to a small server on that computer: the browser here
 * cannot reach it, so the address it ends on is pasted back instead.
 */
export function pastesBackFromHere(prompt: SignInPrompt, remote: boolean): boolean {
  return remote && prompt.type === 'auth_url' && prompt.usesCallbackServer && prompt.acceptsRedirectPaste === true
}

/**
 * A sign-in page of another computer that ends on a loopback address, with no address or code to paste back: a
 * browser link whose page returns to a server on that computer, or any page that names a loopback address (a device
 * page included). It finishes only there, and opened here it would hand the provider's code to whatever listens on
 * that port here.
 */
export function returnsToOtherComputer(prompt: SignInPrompt, remote: boolean): boolean {
  if (!remote) return false
  if (prompt.type === 'device_code') return endsOnLoopback(prompt.verificationUri)
  return prompt.type === 'auth_url' && !offersRedirectPaste(prompt) && (prompt.usesCallbackServer || endsOnLoopback(prompt.url))
}

/** A browser sign-in that nothing listens for: it finishes only with the code or address pasted here, so the field shows at once. */
export function pastesOnly(prompt: SignInPrompt): boolean {
  return offersRedirectPaste(prompt) && prompt.type === 'auth_url' && !prompt.usesCallbackServer
}

/** What to say when the sign-in refuses an answer. */
export function refusedText(response: SignInResponse): string {
  return response.kind === 'redirect_url'
    ? "That address didn't finish the sign-in. Copy the full address from the browser again and paste it here."
    : "The sign-in didn't take that answer. Try again."
}

/**
 * A provider sign-in started with `providers.instances.signIn`: shows the step the operation asks
 * for (a browser link, a device code, a field, a choice) and answers it with `respondSignIn`.
 * Closing cancels the sign-in. It closes itself when the operation completes. A failed sign-in stays
 * open with its reason and, given `onRetry`, Try again, which starts a fresh sign-in the same way the
 * first one was started (the dialog follows it through its new `operationId`).
 *
 * On Settings → Providers of another computer the sign-in runs there: its link opens in this computer's browser,
 * and an answer typed here goes to that computer only. `olderComputer`: that computer runs an older Mousse (its start
 * did not say `remoteSignIn`), whose sign-in may open a browser there instead; one line says so.
 */
export function SignInDialog({
  operationId,
  name,
  onClose,
  onRetry,
  olderComputer = false
}: {
  operationId: string | null
  name: string
  onClose: () => void
  onRetry?: () => Promise<void>
  olderComputer?: boolean
}) {
  const { api, node, name: computerName } = useProvidersComputer()
  const event = useProviderSnapshotsStore((state) => (operationId ? state.operations[operationId] : undefined))
  const latestPrompt = useProviderSnapshotsStore((state) => (operationId ? state.prompts[operationId] : undefined))
  /** An answered field or choice gives way to progress until the next step arrives. */
  const [answered, setAnswered] = useState<string | null>(null)
  const failed = event?.phase === 'failed'
  const prompt = latestPrompt && !failed && latestPrompt.promptId !== answered ? latestPrompt : null
  const checkingPaste = latestPrompt?.type === 'auth_url' && latestPrompt.promptId === answered
  const progress = event?.phase === 'progress' ? event.message : null
  const [value, setValue] = useState('')
  const [showPaste, setShowPaste] = useState(false)
  const [copied, setCopied] = useState<'link' | 'code' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [retrying, setRetrying] = useState(false)
  const openedRef = useRef<string | null>(null)
  // While the agent starts, the wait is shown as it is: how long it has taken so far.
  const starting = Boolean(operationId) && !prompt && !failed
  const elapsed = useElapsedSeconds(starting)

  useEffect(() => {
    setAnswered(null)
    setValue('')
    setShowPaste(false)
    setError(null)
    openedRef.current = null
  }, [operationId])
  // The browser here cannot finish a sign-in that returns to the other computer: the paste field shows at once.
  const pasteBack = prompt ? pastesBackFromHere(prompt, Boolean(node)) : false
  const pasteOnly = prompt ? pastesOnly(prompt) : false
  useEffect(() => {
    if (pasteBack || pasteOnly) setShowPaste(true)
  }, [pasteBack, pasteOnly])

  useEffect(() => {
    if (event?.phase === 'completed' && checkingPaste && !event.warning) {
      showToast({ key: `sign-in-${operationId}`, tone: 'success', message: `Signed in to ${name}` })
    }
    if (event?.phase === 'completed' || event?.phase === 'cancelled') onClose()
  }, [event, onClose, checkingPaste, operationId, name])

  // A link of another computer that returns there with nothing to paste back: this browser cannot finish it, and
  // opening it here would hand the provider's code to whatever listens on that port here. It is never opened here.
  const returnsThere = prompt ? returnsToOtherComputer(prompt, Boolean(node)) : false
  // Open the browser once per sign-in target so the user never has to hunt for a link.
  const target = returnsThere ? undefined : prompt?.type === 'auth_url' ? prompt.url : prompt?.type === 'device_code' ? prompt.verificationUri : undefined
  useEffect(() => {
    if (!target || openedRef.current === target) return
    openedRef.current = target
    void window.mousse.providers.openLoginUrl(target)
  }, [target])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(null), 1600)
    return () => clearTimeout(timer)
  }, [copied])

  if (!operationId) return null

  const respond = (response: SignInResponse) => {
    setError(null)
    if (response.promptId) setAnswered(response.promptId)
    setValue('')
    void api.instances
      .respondSignIn(operationId, response)
      .then((accepted) => {
        // Refused (a stale prompt, a wrong address): say so and show the step again.
        if (accepted || response.kind === 'cancel') return
        setAnswered(null)
        setError(refusedText(response))
      })
      .catch((failure) => {
        setAnswered(null)
        setError(errorText(failure))
      })
  }
  const cancel = () => {
    if (event?.phase !== 'failed') respond({ kind: 'cancel' })
    onClose()
  }
  const copy = (text: string, which: 'link' | 'code') => void navigator.clipboard.writeText(text).then(() => setCopied(which))
  const failure = error ?? (event?.phase === 'failed' ? event.error.message || 'Sign-in failed.' : null)
  const retry = () => {
    if (!onRetry) return
    setRetrying(true)
    setError(null)
    void onRetry()
      .catch((cause) => setError(errorText(cause)))
      .finally(() => setRetrying(false))
  }

  return (
    <Modal open title={`Sign in to ${name}`} onClose={cancel}>
      <div className="provider-login-body">
        {!prompt && !failed && (
          <div className="provider-login-loading" role="status">
            <Loader2 size={16} className="icon-spin" aria-hidden="true" />
            <span>{progress ?? (checkingPaste ? 'Finishing sign-in…' : 'Starting sign-in…')}</span>
            {elapsed > 0 && <span className="provider-login-elapsed">{elapsed} s</span>}
          </div>
        )}

        {node && olderComputer && !failed && (!prompt || prompt.type === 'auth_url') && (
          <p className="provider-login-hint">
            {computerName ?? 'That computer'} runs an older Mousse, so a browser may open there instead. Update it to sign in from here.
          </p>
        )}

        {prompt?.type === 'auth_url' && (
          <>
            {(prompt.instructions || !returnsThere) && (
              <p className="provider-login-message">
                {prompt.instructions ?? 'We opened your browser to finish signing in. Come back here when you’re done and this window will close on its own.'}
              </p>
            )}
            {returnsThere && (
              <p className="provider-login-hint">
                This sign-in returns to {computerName ?? 'the other computer'}, so it can’t finish here. Open the link on that computer, or sign in there.
              </p>
            )}
            <div className="provider-login-actions">
              {!returnsThere && (
                <button type="button" className="settings-btn" onClick={() => void window.mousse.providers.openLoginUrl(prompt.url)}>
                  <ExternalLink size={14} />
                  Open sign-in page again
                </button>
              )}
              <button type="button" className="settings-btn" onClick={() => copy(prompt.url, 'link')}>
                {copied === 'link' ? <Check size={14} /> : <Copy size={14} />}
                {copied === 'link' ? 'Copied' : 'Copy link'}
              </button>
            </div>
            <div className="provider-login-loading" role="status">
              <Loader2 size={16} className="icon-spin" aria-hidden="true" />
              <span>Waiting for you to finish in the browser…</span>
            </div>
            {offersRedirectPaste(prompt) && (
              <div className="provider-login-fallback">
                {!showPaste ? (
                  <button type="button" className="provider-login-linkbutton" onClick={() => setShowPaste(true)}>
                    Browser didn&apos;t return here?
                  </button>
                ) : (
                  <>
                    {!prompt.pasteMessage && pasteBack && (
                      <p className="provider-login-hint">
                        After signing in, paste the address the browser ended on. It may say it can&apos;t be reached.
                      </p>
                    )}
                    {!prompt.pasteMessage && !pasteBack && (
                      <p className="provider-login-hint">
                        After signing in, copy the full address from the browser&apos;s address bar and paste it here. The page may say it
                        can&apos;t be reached, which is expected.
                      </p>
                    )}
                    <label className="provider-login-label" htmlFor="provider-signin-redirect">
                      {prompt.pasteMessage ?? 'Paste the address your browser ended on'}
                    </label>
                    <input
                      id="provider-signin-redirect"
                      className="provider-login-input"
                      type="text"
                      value={value}
                      autoFocus
                      placeholder={prompt.pasteMessage ? 'Code or address' : 'http://localhost:…'}
                      onChange={(change) => setValue(change.target.value)}
                      onKeyDown={(key) => {
                        if (key.key === 'Enter' && value.trim()) respond({ promptId: prompt.promptId, kind: 'redirect_url', value: value.trim() })
                      }}
                    />
                    <button
                      type="button"
                      className="settings-btn"
                      disabled={!value.trim()}
                      onClick={() => respond({ promptId: prompt.promptId, kind: 'redirect_url', value: value.trim() })}
                    >
                      Continue
                    </button>
                  </>
                )}
              </div>
            )}
          </>
        )}

        {prompt?.type === 'device_code' && (
          <div className="provider-login-device-code">
            <p className="provider-login-message">
              {returnsThere ? (
                <>
                  <strong>{prompt.verificationUri}</strong> is on {computerName ?? 'the other computer'}. Open it there and enter this code:
                </>
              ) : (
                <>
                  We opened <strong>{prompt.verificationUri}</strong>. Enter this code there to connect:
                </>
              )}
            </p>
            <code className="provider-login-code">{prompt.userCode}</code>
            <div className="provider-login-actions">
              <button type="button" className="settings-btn" onClick={() => copy(prompt.userCode, 'code')}>
                {copied === 'code' ? <Check size={14} /> : <Copy size={14} />}
                {copied === 'code' ? 'Copied' : 'Copy code'}
              </button>
              {!returnsThere && (
                <button type="button" className="settings-btn" onClick={() => void window.mousse.providers.openLoginUrl(prompt.verificationUri)}>
                  <ExternalLink size={14} />
                  Open page again
                </button>
              )}
            </div>
          </div>
        )}

        {prompt?.type === 'input' && (
          <>
            <label className="provider-login-label" htmlFor="provider-signin-input">
              {prompt.message}
            </label>
            <input
              id="provider-signin-input"
              className="provider-login-input"
              type={prompt.secret ? 'password' : 'text'}
              placeholder={prompt.placeholder}
              value={value}
              autoFocus
              onChange={(change) => setValue(change.target.value)}
              onKeyDown={(key) => {
                if (key.key === 'Enter') respond({ promptId: prompt.promptId, kind: 'input', value })
              }}
            />
            <button type="button" className="settings-btn" onClick={() => respond({ promptId: prompt.promptId, kind: 'input', value })}>
              Continue
            </button>
          </>
        )}

        {prompt?.type === 'select' && (
          <>
            <p className="provider-login-message">{prompt.message}</p>
            <div className="provider-login-options">
              {prompt.options.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className="provider-login-option"
                  onClick={() => respond({ promptId: prompt.promptId, kind: 'select', value: option.id })}
                >
                  <span>{option.label}</span>
                  {option.description && <small>{option.description}</small>}
                </button>
              ))}
            </div>
          </>
        )}

        {failure && (
          <p className="prov-error" role="alert">
            {failure}
          </p>
        )}
        {failed && onRetry && (
          <div className="provider-login-actions">
            <button type="button" className="settings-btn" disabled={retrying} onClick={retry}>
              Try again
            </button>
          </div>
        )}
      </div>
    </Modal>
  )
}
