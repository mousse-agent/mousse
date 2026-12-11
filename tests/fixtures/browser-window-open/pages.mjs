/**
 * The pages of the window-open fixture: a page with the three ways a page opens a new window (a `target=_blank` link,
 * a sized `window.open` whose popup posts back to its opener and closes itself, and a plain `window.open(url)`), and
 * the pages they open. Served by the Electron test and, for a check in the running app, by `server.mjs`.
 */
const STYLE = '<style>body{font:15px system-ui;margin:32px;line-height:1.6}a,button{font:inherit;display:block;margin:12px 0}#received{color:#0a7d32;font-weight:600}</style>'

/** The HTML for `path`, or undefined for an address the fixture does not serve. */
export function windowOpenPage(path) {
  if (path === '/') return `<!doctype html><title>Window open fixture</title>${STYLE}
<h1>Window open fixture</h1>
<a id="blank" href="/tab" target="_blank">A target=_blank link</a>
<button id="popup" type="button">window.open with a size (sign-in popup)</button>
<button id="plain" type="button">A plain window.open(url)</button>
<p>Popup message: <span id="received">none yet</span></p>
<script>
  window.received = []
  addEventListener('message', (event) => {
    if (event.origin !== location.origin) return
    window.received.push(event.data)
    document.getElementById('received').textContent = JSON.stringify(event.data)
  })
  document.getElementById('popup').addEventListener('click', () => { window.openedPopup = window.open('/popup', 'x', 'width=500,height=600') })
  document.getElementById('plain').addEventListener('click', () => { window.open('/plain') })
</script>`
  if (path === '/popup') return `<!doctype html><title>Sign-in popup</title>${STYLE}
<h1>Sign-in popup</h1><p>Posting to the opener, then closing.</p>
<script>
  const params = new URLSearchParams(location.search)
  window.opener.postMessage({ from: 'popup', signedIn: true }, location.origin)
  setTimeout(() => window.close(), Number(params.get('closeAfter') ?? 300))
</script>`
  if (path === '/tab') return `<!doctype html><title>Linked tab</title>${STYLE}<h1>Opened by a target=_blank link</h1>`
  if (path === '/plain') return `<!doctype html><title>Plain window.open tab</title>${STYLE}<h1>Opened by window.open(url)</h1>`
  return undefined
}
