/**
 * Passkeys in the in-app browser (a thread's browser tabs and their pop-ups).
 *
 * Electron has no passkey window of its own on Linux and macOS: no QR code to sign in with a phone, no passkeys stored
 * on the computer, and no PIN prompt for a security key. Chromium still tells pages that phone sign-in and passkey
 * autofill are available, so a site offers a passkey first, and its request then waits for minutes with nothing on
 * screen. Pages here are told what can really work, so sites go straight to a password or another way to sign in, and
 * a passkey request that still comes ends after a deadline instead of waiting (`limitPasskeyRequestWait`); a security
 * key that needs no PIN still signs in within it. On Windows, Electron hands a request to Windows' own passkey window,
 * so pages there are left as they are.
 */

/** Whether pages need the correction on `platform` (Node's `process.platform`): everywhere but Windows. */
export function passkeysNeedHonestReport(platform: string): boolean {
  return platform !== 'win32'
}

/** The part of a page's `PublicKeyCredential` the correction replaces. */
interface PasskeyQueries {
  isConditionalMediationAvailable?: () => Promise<boolean>
  getClientCapabilities?: () => Promise<Record<string, boolean>>
}

/**
 * Corrects what the page's `PublicKeyCredential` reports: passkey autofill is not available, and of the client
 * capabilities, phone sign-in (`hybridTransport`), autofill (`conditionalGet`, `conditionalCreate`) and immediate
 * requests (`immediateGet`) are false, and a passkey on this computer (`passkeyPlatformAuthenticator`) is only there
 * with a platform authenticator. Every other capability is the browser's own answer.
 *
 * The preload runs it in the page's own world before the page's scripts, as a copy of its source, so it uses nothing
 * from outside itself.
 */
export function reportPasskeySupportHonestly(): void {
  const credential = (globalThis as unknown as { PublicKeyCredential?: PasskeyQueries }).PublicKeyCredential
  if (!credential) return
  const replace = (name: keyof PasskeyQueries, value: () => Promise<unknown>): void => {
    try {
      Object.defineProperty(credential, name, { value, writable: true, configurable: true, enumerable: false })
    } catch {
      // Nothing to correct on a page that made it read-only first.
    }
  }
  if (typeof credential.isConditionalMediationAvailable === 'function') {
    replace('isConditionalMediationAvailable', () => Promise.resolve(false))
  }
  const read = credential.getClientCapabilities
  if (typeof read === 'function') {
    replace('getClientCapabilities', () =>
      Promise.resolve(read.call(credential)).then((reported) => {
        const honest: Record<string, boolean> = { ...reported }
        for (const name of ['hybridTransport', 'conditionalGet', 'conditionalCreate', 'immediateGet']) {
          if (name in honest) honest[name] = false
        }
        if ('passkeyPlatformAuthenticator' in honest) {
          honest.passkeyPlatformAuthenticator = honest.userVerifyingPlatformAuthenticator === true
        }
        return honest
      })
    )
  }
}

/**
 * How long a passkey request (`navigator.credentials.get` or `.create` with `publicKey`) may wait before the page is
 * told it failed. With nothing on screen to answer it, Chromium otherwise leaves it waiting for minutes, and the page
 * with it. A security key that needs no PIN answers well within this.
 */
export const PASSKEY_REQUEST_DEADLINE_MS = 12_000

/** Whether passkey requests get the deadline on `platform` (Node's `process.platform`): where Electron has no passkey window. */
export function passkeyRequestsNeedDeadline(platform: string): boolean {
  return passkeysNeedHonestReport(platform)
}

/** The part of `navigator.credentials` the deadline wraps. */
interface CredentialRequests {
  get?: (options?: CredentialRequestShape) => Promise<unknown>
  create?: (options?: CredentialRequestShape) => Promise<unknown>
}

interface CredentialRequestShape {
  publicKey?: unknown
  mediation?: string
  signal?: AbortSignal
}

/**
 * Makes a page's passkey requests end within `deadlineMs`: past it, the request is cancelled and the page's promise
 * rejects with a `NotAllowedError`, the error a person declining the prompt gives, so the site offers another way to
 * sign in. Only requests with `publicKey` get it; a password or federated request, and a passkey autofill request
 * (`mediation: 'conditional'`, which waits for the person by design) are passed through untouched. A page's own
 * `signal` still cancels the request, with the page's reason.
 *
 * The preload runs it in the page's own world before the page's scripts, as a copy of its source, so it uses nothing
 * from outside itself.
 */
export function limitPasskeyRequestWait(deadlineMs: number): void {
  const credentials = (globalThis as unknown as { navigator?: { credentials?: CredentialRequests } }).navigator?.credentials
  if (!credentials) return
  const owner = (Object.getPrototypeOf(credentials) ?? credentials) as CredentialRequests
  for (const name of ['get', 'create'] as const) {
    const request = owner[name]
    if (typeof request !== 'function') continue
    const limited = function (this: unknown, options?: CredentialRequestShape): Promise<unknown> {
      if (!options || typeof options !== 'object' || !options.publicKey || options.mediation === 'conditional') {
        return request.call(this, options)
      }
      const own = options.signal
      if (own?.aborted) return request.call(this, options)
      const controller = new AbortController()
      const forward = (): void => controller.abort(own?.reason)
      own?.addEventListener('abort', forward, { once: true })
      const pending = request.call(this, { ...options, signal: controller.signal })
      return new Promise((resolve, reject) => {
        let settled = false
        const finish = (): boolean => {
          if (settled) return false
          settled = true
          clearTimeout(timer)
          own?.removeEventListener('abort', forward)
          return true
        }
        const timer = setTimeout(() => {
          if (!finish()) return
          const error = new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError')
          // Cancels the request in the browser too, so the next one is not refused as already pending.
          controller.abort(error)
          reject(error)
        }, deadlineMs)
        pending.then(
          (value) => { if (finish()) resolve(value) },
          (error: unknown) => { if (finish()) reject(error) }
        )
      })
    }
    try {
      Object.defineProperty(owner, name, { value: limited, writable: true, configurable: true, enumerable: true })
    } catch {
      // A page that made it read-only first keeps the browser's own request.
    }
  }
}
