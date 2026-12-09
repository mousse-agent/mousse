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
 * legacy `getUserMedia` calls become `undefined` on `Navigator.prototype` too, and child frames (`about:blank`,
 * `srcdoc`, `<frame>`, `<object>`) are neutered synchronously during DOM insertion (before page code can read
 * `window[0]`) as well as on `contentWindow`/`contentDocument` access. Self-contained: it is serialized into the main
 * world, so it closes over nothing. Returns the names it locked on `target`.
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
      const neuterFramesNow = () => {
        const length = typeof win.length === 'number' ? win.length : 0
        for (let index = 0; index < length; index++) {
          try {
            neuter(win[index] as Record<string, unknown>, false)
          } catch {
            /* cross-origin */
          }
        }
      }
      // Synchronously neuter child frames right as DOM insertion finishes, closing the `appendChild(iframe); window[0]` window.
      const wrapInsertion = (proto: Record<string, unknown> | undefined, methodNames: readonly string[]) => {
        if (!proto) return
        for (const method of methodNames) {
          const original = proto[method]
          if (typeof original !== 'function') continue
          const desc = Object.getOwnPropertyDescriptor(proto, method)
          if (desc && !desc.configurable && !desc.writable) continue
          Object.defineProperty(proto, method, {
            configurable: false,
            writable: false,
            enumerable: desc?.enumerable ?? false,
            value: function (this: unknown, ...args: unknown[]) {
              const result = (original as (...a: unknown[]) => unknown).apply(this, args)
              neuterFramesNow()
              return result
            }
          })
        }
      }
      const wrapSetter = (proto: Record<string, unknown> | undefined, propNames: readonly string[]) => {
        if (!proto) return
        for (const prop of propNames) {
          const desc = Object.getOwnPropertyDescriptor(proto, prop)
          if (!desc?.set || !desc.configurable) continue
          const set = desc.set
          Object.defineProperty(proto, prop, {
            configurable: false,
            enumerable: desc.enumerable,
            get: desc.get,
            set(this: unknown, value: unknown) {
              set.call(this, value)
              neuterFramesNow()
            }
          })
        }
      }
      wrapInsertion((win.Node as { prototype?: Record<string, unknown> } | undefined)?.prototype, ['appendChild', 'insertBefore', 'replaceChild'])
      wrapInsertion((win.Element as { prototype?: Record<string, unknown> } | undefined)?.prototype, ['append', 'prepend', 'after', 'before', 'replaceWith', 'replaceChildren', 'insertAdjacentElement', 'insertAdjacentHTML', 'setHTMLUnsafe'])
      wrapInsertion((win.Document as { prototype?: Record<string, unknown> } | undefined)?.prototype, ['append', 'prepend', 'replaceChildren', 'write', 'writeln'])
      wrapInsertion((win.DocumentFragment as { prototype?: Record<string, unknown> } | undefined)?.prototype, ['append', 'prepend', 'replaceChildren'])
      wrapInsertion((win.Range as { prototype?: Record<string, unknown> } | undefined)?.prototype, ['insertNode'])
      wrapSetter((win.Element as { prototype?: Record<string, unknown> } | undefined)?.prototype, ['innerHTML', 'outerHTML'])
      wrapSetter((win.ShadowRoot as { prototype?: Record<string, unknown> } | undefined)?.prototype, ['innerHTML'])
      const Observer = win.MutationObserver as (new (callback: () => void) => { observe(node: unknown, options: object): void }) | undefined
      const doc = win.document as unknown
      if (Observer && doc) {
        new Observer(neuterFramesNow).observe(doc, { childList: true, subtree: true })
      }
    } catch {
      /* best effort: the main-process policy still applies */
    }
  }
  neuter((target ?? globalThis) as Record<string, unknown>, true)
  return locked
}
