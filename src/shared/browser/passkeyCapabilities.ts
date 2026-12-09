/**
 * Passkeys in the in-app browser (a thread's browser tabs and their pop-ups).
 *
 * Electron has no passkey window of its own on Linux and macOS: no QR code to sign in with a phone, no passkeys stored
 * on the computer, and no PIN prompt for a security key. Chromium still tells pages that phone sign-in and passkey
 * autofill are available, so a site offers a passkey first, and its request then waits for minutes with nothing on
 * screen. Pages here are told what can really work, so sites go straight to a password or another way to sign in.
 * Requests themselves are left alone: a security key that needs no PIN still signs in. On Windows, Electron hands a
 * request to Windows' own passkey window, so pages there are left as they are.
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
