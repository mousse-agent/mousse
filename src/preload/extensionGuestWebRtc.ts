/** The WebRTC and capture globals a panel guest never gets: their traffic would bypass the HTTPS request allowlist. */
export const GUEST_WEBRTC_GLOBALS = [
  'RTCPeerConnection',
  'webkitRTCPeerConnection',
  'mozRTCPeerConnection',
  'RTCSessionDescription',
  'RTCIceCandidate',
  'RTCDataChannel',
  'RTCRtpSender',
  'RTCRtpReceiver',
  'RTCRtpTransceiver',
  'RTCDtlsTransport',
  'RTCIceTransport',
  'RTCSctpTransport',
  'RTCCertificate',
  'RTCEncodedAudioFrame',
  'RTCEncodedVideoFrame',
  'RTCDTMFSender'
] as const

/**
 * Removes WebRTC from a guest's main world, before any page script runs: every name in `names` becomes a
 * non-configurable `undefined` (on the window and its prototype chain's own copies), `navigator.mediaDevices` and the
 * legacy `getUserMedia` calls become `undefined` on `Navigator.prototype` too, and same-origin child frames
 * (`about:blank`, `srcdoc`) get the same treatment when the page reaches them through `contentWindow` or
 * `contentDocument`, or as soon as they are inserted. Self-contained: it is serialized into the main world, so it
 * closes over nothing. Returns the names it locked on `target`.
 *
 * This is defense in depth next to `setWebRTCIPHandlingPolicy`, the request allowlist and the CSP: a page that
 * synchronously reads `window[0]` of a frame it just inserted can still reach that frame's globals before the
 * observer runs, which is why the main-process policy stays on as well.
 */
export function disableGuestWebRtc(target: unknown, names: readonly string[]): string[] {
  const locked: string[] = []
  const lock = (owner: object | null | undefined, name: string): boolean => {
    if (!owner) return false
    try {
      const current = Object.getOwnPropertyDescriptor(owner, name)
      if (current && !current.configurable) return current.value === undefined && !current.get
      Object.defineProperty(owner, name, { value: undefined, writable: false, configurable: false, enumerable: false })
      return true
    } catch {
      return false
    }
  }
  const lockGetter = (owner: object | null | undefined, name: string) => {
    if (!owner) return
    try {
      const current = Object.getOwnPropertyDescriptor(owner, name)
      if (current && !current.configurable) return
      Object.defineProperty(owner, name, { get: () => undefined, set: undefined, configurable: false, enumerable: false })
    } catch {
      /* best effort */
    }
  }
  const neutered = new WeakSet<object>()
  const neuter = (win: Record<string, unknown> | null | undefined, top: boolean) => {
    if (!win || typeof win !== 'object' || neutered.has(win)) return
    try {
      neutered.add(win)
      for (const name of names) {
        if (lock(win, name) && top) locked.push(name)
        // A copy further up the chain (Window.prototype) must not be reachable either.
        for (let proto = Object.getPrototypeOf(win); proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto)) {
          if (Object.hasOwn(proto, name)) lock(proto, name)
        }
      }
      const nav = win.navigator as Record<string, unknown> | undefined
      const NavigatorCtor = win.Navigator as { prototype?: object } | undefined
      for (const name of ['mediaDevices', 'getUserMedia', 'webkitGetUserMedia', 'mozGetUserMedia']) {
        lockGetter(NavigatorCtor?.prototype, name)
        if (nav) lock(nav, name)
      }
      // Same-origin child frames carry fresh copies of every global: neuter them when the page reaches for them.
      for (const ctorName of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
        const proto = (win[ctorName] as { prototype?: object } | undefined)?.prototype
        if (!proto) continue
        for (const accessor of ['contentWindow', 'contentDocument']) {
          const original = Object.getOwnPropertyDescriptor(proto, accessor)
          if (!original?.get || !original.configurable) continue
          const get = original.get
          Object.defineProperty(proto, accessor, {
            configurable: false,
            enumerable: original.enumerable,
            get(this: unknown) {
              const value = get.call(this) as { defaultView?: unknown } | null
              try {
                neuter((accessor === 'contentWindow' ? value : value?.defaultView) as Record<string, unknown> | null, false)
              } catch {
                /* cross-origin: unreachable from here anyway */
              }
              return value
            }
          })
        }
      }
      const Observer = win.MutationObserver as (new (callback: () => void) => { observe(node: unknown, options: object): void }) | undefined
      const doc = win.document as unknown
      if (Observer && doc) {
        new Observer(() => {
          const length = typeof win.length === 'number' ? win.length : 0
          for (let index = 0; index < length; index++) {
            try {
              neuter(win[index] as Record<string, unknown>, false)
            } catch {
              /* cross-origin */
            }
          }
        }).observe(doc, { childList: true, subtree: true })
      }
    } catch {
      /* best effort: the main-process policy still applies */
    }
  }
  neuter((target ?? globalThis) as Record<string, unknown>, true)
  return locked
}
