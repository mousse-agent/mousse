import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { app, BrowserWindow } from 'electron'
import { NativeTabs } from '../../../src/main/browser/NativeTabs'
import { BROWSER_HOST_MAX_PAGE_TEXT_CHARS } from '../../../src/shared/browserHostTransport'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

/**
 * Where the keyboard is in a hidden tab (`NativeTabs.focus`): the field's kind only, a generation that rises with each
 * focus change and each new document, and text typed for one generation refused whole once focus moved on. What a page
 * read shows of a password: one a person or agent typed, never a saved one Mousse typed.
 */
runWithoutGpu({ app, BrowserWindow })
if (process.platform === 'linux') app.commandLine.appendSwitch('ozone-platform', 'headless')
app.setPath('userData', process.env.TEST_BROWSER_HOME!)

/**
 * A frame of another site (`localhost` against the page's `127.0.0.1`), as a card field or an embedded sign-in is: its
 * field takes the keyboard with the frame.
 */
const OTHER = (port: number) => `<!doctype html><input id="other-field"><input id="other-pass" type="password">
<form action="http://127.0.0.1:${port}/sent" target="_top"><input id="other-search"></form>
<script>
// A page slow to take typing (its main thread busy inside the input), or one that applies typed text later itself.
addEventListener('beforeinput', (event) => {
  if (window.slowInput) { const end = Date.now() + 2500; while (Date.now() < end); }
  if (window.lateInput) {
    event.preventDefault();
    const into = document.getElementById(window.lateInput);
    const text = event.data;
    setTimeout(() => { into.value += text }, 100);
  }
}, true);
</script>
<script>addEventListener('focus', () => { if (document.activeElement === document.body) document.getElementById('other-field').focus() })</script>`

/** The next step of the frame of another site (a card's 3-D Secure or one-time code): a new document, its field focused. */
const OTHER_STEP = `<!doctype html><input id="otp" autofocus>`

const page = (port: number) => `<!doctype html><title>Sign in</title>
<p id="words" style="margin:0;font:40px/60px sans-serif;white-space:nowrap">alpha beta gamma delta epsilon</p>
<input id="name" value=""><input id="pass" type="password" value=""><textarea id="notes"></textarea>
<input id="agree" type="checkbox"><div id="rich" contenteditable="true"></div>
<iframe id="frame" srcdoc="<input id='inner'>"></iframe>
<iframe id="other" src="http://localhost:${port}/other"></iframe>`

app.whenReady().then(async () => {
  const site = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/html')
    const { port } = site.address() as { port: number }
    response.end(request.url === '/other' ? OTHER(port) : request.url === '/other-step' ? OTHER_STEP : page(port))
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  const address = site.address()
  if (!address || typeof address === 'string') throw new Error('No fixture address')
  const url = `http://127.0.0.1:${address.port}/`

  const tabs = new NativeTabs()
  const id = tabs.open({ profileId: 'one', threadId: 'bot-home', session: { kind: 'bot', botId: 'helper' } })
  const tab = tabs.contents(id)
  /** Loads the fixture page anew: a new document. */
  const load = async (): Promise<void> => {
    const finished = once(tab, 'did-finish-load')
    tabs.navigate(id, url)
    await finished
  }
  await load()
  const focusOn = (field: string) => tab.executeJavaScript(`document.getElementById(${JSON.stringify(field)}).focus()`)
  const values = () => tab.executeJavaScript(`[document.getElementById("name").value, document.getElementById("pass").value]`) as Promise<string[]>

  const blank = await tabs.focus(id)
  assert.equal(blank?.kind, 'none')

  await focusOn('name')
  const name = (await tabs.focus(id))!
  assert.equal(name.kind, 'text')
  assert.ok(name.generation > blank!.generation)
  // Read again with nothing moved: the same generation.
  assert.deepEqual(await tabs.focus(id), name)

  await focusOn('pass')
  const pass = (await tabs.focus(id))!
  assert.equal(pass.kind, 'password')
  assert.ok(pass.generation > name.generation)

  for (const [field, kind] of [['notes', 'textarea'], ['rich', 'contenteditable'], ['agree', 'none']] as const) {
    await focusOn(field)
    assert.equal((await tabs.focus(id))?.kind, kind)
  }
  // A same-origin frame is looked into.
  await tab.executeJavaScript(`frame.contentDocument.getElementById('inner').focus()`)
  assert.equal((await tabs.focus(id))?.kind, 'text')

  // Text typed for the focus it was typed for lands; for one that moved on, none of it does.
  await focusOn('pass')
  const now = (await tabs.focus(id))!
  await tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: 'abc' }, undefined, now.generation)
  assert.deepEqual(await values(), ['', 'abc'])
  await focusOn('name')
  await assert.rejects(
    tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: 'zzz' }, undefined, now.generation),
    (error: { code?: string }) => error.code === 'focus_changed'
  )
  assert.deepEqual(await values(), ['', 'abc'])

  // A saved sign-in password goes only into the focused password field of its own site, and is cleared if the page
  // later shows that field as plain text.
  const pageOrigin = new URL(url).origin
  const signIn = (text: string, origin: string) => tabs.input(id, tabs.documentVersion(id), { kind: 'text', text }, undefined, undefined, origin)
  const refused = (error: { code?: string }) => error.code === 'sign_in_refused'
  const read = async () => (await tabs.readText(id))!.text
  assert.match(await read(), /\[abc\]/)
  await tab.executeJavaScript(`document.getElementById('pass').value = ''`)
  await focusOn('pass')
  await signIn('pw-1', pageOrigin)
  assert.deepEqual(await values(), ['', 'pw-1'])
  // No read of this page shows it, nor any part of it the page put elsewhere: what is typed here reads as hidden.
  await tab.executeJavaScript(`document.getElementById('name').value = 'pw-'; document.getElementById('rich').textContent = 'w-1'`)
  assert.match(await read(), /epsilon\n\[hidden\] \[hidden\] \[ \] \[hidden\]$/)
  // Nor does another tab of the site that kept it, where the cut would leave part of it either. Other fields read there.
  const twin = tabs.open({ profileId: 'one', threadId: 'bot-home', session: { kind: 'bot', botId: 'helper' } })
  const twinLoaded = once(tabs.contents(twin), 'did-finish-load')
  tabs.navigate(twin, url)
  await twinLoaded
  await tabs.contents(twin).executeJavaScript(`document.getElementById('pass').value = 'pw-'; document.getElementById('notes').value = 'pw-1'
    document.getElementById('name').value = 'Gate 6'; document.getElementById('rich').innerHTML = 'so p<b>w-1</b>'
    document.body.append(Object.assign(document.createElementNS('urn:x', 'SELECT'), { textContent: 'no real list' }))`)
  assert.match((await tabs.readText(twin))!.text, /\[Gate 6\] \[hidden\] \[••••\] \[ \]\nso ••••\nno real list$/)
  await tabs.contents(twin).executeJavaScript(`document.body.textContent = 'x'.repeat(${BROWSER_HOST_MAX_PAGE_TEXT_CHARS - 3}) + 'pw-1'`)
  assert.deepEqual(await tabs.readText(twin), { text: 'x'.repeat(BROWSER_HOST_MAX_PAGE_TEXT_CHARS - 3) + '•••', truncated: true })
  // On another site the same words are nothing secret.
  const elsewhere = once(tabs.contents(twin), 'did-finish-load')
  tabs.navigate(twin, url.replace('127.0.0.1', 'localhost'))
  await elsewhere
  await tabs.contents(twin).executeJavaScript(`document.getElementById('pass').value = 'my pw-1'`)
  assert.match((await tabs.readText(twin))!.text, /epsilon\n\[my pw-1\] \[ \]/)
  tabs.close(twin)
  await tab.executeJavaScript(`document.getElementById('name').value = ''; document.getElementById('rich').textContent = ''`)
  await tabs.input(id, tabs.documentVersion(id), { kind: 'key', key: 'Backspace' })
  for (let tries = 0; tries < 50 && (await values())[1] !== 'pw-'; tries++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(await values(), ['', 'pw-'])
  assert.doesNotMatch(await read(), /pw-/)
  await tab.executeJavaScript(`document.getElementById('pass').value = 'pw-1'`)
  await focusOn('name')
  await assert.rejects(signIn('pw-2', pageOrigin), refused)
  await focusOn('pass')
  await assert.rejects(signIn('pw-3', 'https://example.com'), (error: { code?: string; message?: string }) => refused(error) && /example\.com/.test(error.message ?? ''))
  assert.deepEqual(await values(), ['', 'pw-1'])
  await tab.executeJavaScript(`document.getElementById('pass').type = 'text'`)
  for (let tries = 0; tries < 50 && (await values())[1] !== ''; tries++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.deepEqual(await values(), ['', ''])

  // The keyboard moves to another field between the check and the typing: what that field got is emptied, the
  // password field keeps nothing, and the typing fails. In a frame of the same site too.
  const typeOnce = (before: () => Promise<unknown>, after: () => Promise<unknown>) => {
    const insertText = tab.insertText.bind(tab)
    tab.insertText = async (text: string) => {
      tab.insertText = insertText
      await before()
      await insertText(text)
      await after()
    }
  }
  const inner = `document.getElementById('frame').contentDocument.getElementById('inner')`
  await tab.executeJavaScript(`document.getElementById('pass').type = 'password'`)
  for (const steal of [`document.getElementById('name').focus()`, `${inner}.focus()`]) {
    await focusOn('pass')
    typeOnce(() => tab.executeJavaScript(steal), async () => {})
    await assert.rejects(signIn('pw-4', pageOrigin), refused)
    assert.deepEqual(await values(), ['', ''], 'neither field keeps any of the password')
    assert.equal(await tab.executeJavaScript(`${inner}.value`), '', 'nor the frame that took the keyboard')
  }

  // The page shows the field as plain text right after the typing, before it is watched: it is emptied at once.
  await focusOn('pass')
  typeOnce(async () => {}, () => tab.executeJavaScript(`document.getElementById('pass').type = 'text'`))
  await assert.rejects(signIn('pw-5', pageOrigin), refused)
  assert.deepEqual(await values(), ['', ''])
  await tab.executeJavaScript(`document.getElementById('pass').type = 'password'`)

  // A field in a frame of another site (a card field, an embedded sign-in) is typed into, keys too, and the tab lives
  // on: Electron's own typing would crash its page, so it goes through the DevTools protocol.
  const otherOrigin = `http://localhost:${address.port}`
  const other = () => tab.mainFrame.frames.find((frame) => frame.origin === otherOrigin)!
  const otherValue = (field: string) => other().executeJavaScript(`document.getElementById(${JSON.stringify(field)}).value`) as Promise<string>
  /** Gives the keyboard to `field` in the frame of another site, once Electron reports that frame focused. */
  const focusInOther = async (field: string): Promise<void> => {
    await tab.executeJavaScript(`document.getElementById('other').focus()`)
    for (let tries = 0; tries < 100 && tab.focusedFrame?.origin !== otherOrigin; tries++) await new Promise((resolve) => setTimeout(resolve, 10))
    assert.equal(tab.focusedFrame?.origin, otherOrigin, 'the frame of another site has the keyboard')
    await other().executeJavaScript(`document.getElementById(${JSON.stringify(field)}).focus()`)
  }
  await focusInOther('other-field')
  const framed = (await tabs.focus(id))!
  await tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: 'héllo' }, undefined, framed.generation)
  assert.equal(await otherValue('other-field'), 'héllo')
  await tabs.input(id, tabs.documentVersion(id), { kind: 'key', key: 'Backspace' })
  assert.equal(await otherValue('other-field'), 'héll')
  assert.equal(await tab.executeJavaScript('1 + 1'), 2)
  assert.equal(tab.debugger.isAttached(), false, 'the DevTools protocol is let go after each input')

  // A saved password goes into the frame's password field only for the frame's own site, and the guard holds there.
  await focusInOther('other-pass')
  await assert.rejects(signIn('pw-6', pageOrigin), refused)
  assert.equal(await otherValue('other-pass'), '')
  await signIn('pw-7', otherOrigin)
  assert.equal(await otherValue('other-pass'), 'pw-7')
  await other().executeJavaScript(`document.getElementById('other-pass').type = 'text'`)
  for (let tries = 0; tries < 50 && (await otherValue('other-pass')) !== ''; tries++) await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(await otherValue('other-pass'), '', 'shown as plain text, the frame\'s field is emptied')
  await other().executeJavaScript(`document.getElementById('other-pass').type = 'password'`)
  // The keyboard leaves the frame between the check and the typing: what got the password is emptied, and it fails.
  await focusInOther('other-pass')
  const sendCommand = tab.debugger.sendCommand.bind(tab.debugger)
  tab.debugger.sendCommand = async (method: string, params?: object) => {
    tab.debugger.sendCommand = sendCommand
    await focusOn('name')
    return sendCommand(method, params)
  }
  await assert.rejects(signIn('pw-8', otherOrigin), refused)
  assert.deepEqual(await values(), ['', ''], 'the field that took the keyboard keeps none of it')
  assert.equal(await otherValue('other-pass'), '')

  // The frame moves the keyboard between its own fields (card number to CVC): text fenced on the first is refused.
  await focusInOther('other-field')
  const cardNumber = (await tabs.focus(id))!
  assert.deepEqual(await tabs.focus(id), cardNumber, 'nothing moved: the same generation')
  await other().executeJavaScript(`document.getElementById('other-pass').focus()`)
  await assert.rejects(
    tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: '4242' }, undefined, cardNumber.generation),
    (error: { code?: string }) => error.code === 'focus_changed'
  )
  assert.equal(await otherValue('other-pass'), '', 'nothing lands in the field the keyboard moved to')
  const cvc = (await tabs.focus(id))!
  assert.ok(cvc.generation > cardNumber.generation, 'a move inside the frame raises the generation')

  // An input through the protocol that never finishes is given up in time, the protocol is let go, and typing works
  // again; a sign-in whose typing finished too late fails, and none of it lands afterwards.
  const { setTimeout: wait } = await import('node:timers/promises')
  await other().executeJavaScript(`document.getElementById('other-field').value = ''`)
  await focusInOther('other-field')
  tab.debugger.sendCommand = async () => {
    tab.debugger.sendCommand = sendCommand
    return new Promise(() => {})
  }
  const stuckAt = Date.now()
  await assert.rejects(tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: 'stuck' }))
  assert.ok(Date.now() - stuckAt < 4000, 'given up in time')
  assert.equal(tab.debugger.isAttached(), false, 'the protocol is let go')
  await tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: 'again' })
  assert.equal(await otherValue('other-field'), 'again')
  await other().executeJavaScript(`document.getElementById('other-pass').value = ''`)
  await focusInOther('other-pass')
  tab.debugger.sendCommand = async (method: string, params?: object) => {
    tab.debugger.sendCommand = sendCommand
    await wait(2500)
    return sendCommand(method, params)
  }
  await assert.rejects(signIn('pw-9', otherOrigin), refused)
  await wait(2000)
  assert.equal(await otherValue('other-pass'), '', 'none of the password lands after the typing failed')
  assert.equal(tab.debugger.isAttached(), false)

  // Typing still inside the frame's process when the check runs: the check is a script in that frame, which its main
  // thread runs after the input it already has, so it sees the password and empties it.
  await other().executeJavaScript(`document.getElementById('other-pass').value = ''; window.slowInput = true`)
  await focusInOther('other-pass')
  await assert.rejects(signIn('pw-10', otherOrigin), refused)
  await other().executeJavaScript('window.slowInput = false')
  await wait(500)
  assert.equal(await otherValue('other-pass'), '', 'the password held in the page process is emptied once it lands')
  // A page that applies typed text later, in the checked field or in another of its fields: swept after a settle.
  for (const into of ['other-pass', 'other-field']) {
    await other().executeJavaScript(`document.getElementById('other-pass').value = ''; document.getElementById('other-field').value = ''; window.lateInput = ${JSON.stringify(into)}`)
    await focusInOther('other-pass')
    await assert.rejects(signIn('pw-11', otherOrigin), refused)
    await wait(300)
    assert.equal(await otherValue(into), '', `a password the page put in ${into} after the check is emptied`)
  }
  await other().executeJavaScript('window.lateInput = null')

  // The frame of another site moves to its next step (a new document, same site and process) with a field autofocused:
  // a new key, so text fenced on the step before is refused.
  await focusInOther('other-field')
  const step = (await tabs.focus(id))!
  const stepped = once(tab, 'did-frame-finish-load')
  await other().executeJavaScript(`location.href = '/other-step'`)
  await stepped
  for (let tries = 0; tries < 100 && !(await other()?.executeJavaScript(`document.activeElement && document.activeElement.id === 'otp'`).catch(() => false)); tries++) await wait(10)
  await assert.rejects(
    tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: '123456' }, undefined, step.generation),
    (error: { code?: string }) => error.code === 'focus_changed'
  )
  assert.equal(await other().executeJavaScript(`document.getElementById('otp').value`), '', 'nothing lands on the new step')
  assert.ok((await tabs.focus(id))!.generation > step.generation)
  const back = once(tab, 'did-frame-finish-load')
  await other().executeJavaScript(`location.href = '/other'`)
  await back

  // A press held and dragged across text selects it, as a long press on the phone does.
  const at = (x: number) => ({ x, y: 30 / 768 })
  await tab.executeJavaScript('getSelection().removeAllRanges()')
  for (const [type, x] of [['down', 0.01], ['move', 0.2], ['move', 0.4], ['up', 0.4]] as const)
    await tabs.input(id, tabs.documentVersion(id), { kind: 'pointer', type, ...at(x) })
  const selected = await tab.executeJavaScript('String(getSelection())') as string
  assert.ok(selected.startsWith('alpha'), `a drag selects the text it crossed (${JSON.stringify(selected)})`)

  // Control changes hands mid long-press: the button remote input pressed is let go where it went down, once.
  await tab.executeJavaScript(`window.ups = 0; addEventListener('mouseup', () => { window.ups += 1 })`)
  await tabs.input(id, tabs.documentVersion(id), { kind: 'pointer', type: 'down', ...at(0.1) })
  assert.equal(tabs.isPressed(id), true)
  const input = tabs.input.bind(tabs)
  const letGoSent: unknown[] = []
  tabs.input = (...args: Parameters<typeof input>) => { letGoSent.push(args[2]); return input(...args) }
  await tabs.letGo(id)
  assert.equal(tabs.isPressed(id), false)
  assert.deepEqual(letGoSent, [{ kind: 'pointer', type: 'up', ...at(0.1) }], 'one release where the button went down')
  for (let tries = 0; tries < 50 && (await tab.executeJavaScript('window.ups')) < 1; tries++) await wait(10)
  assert.ok(await tab.executeJavaScript('window.ups') as number >= 1, 'the page saw the button let go')
  // Once nothing is pressed, a let-go sends nothing at all.
  await tabs.letGo(id)
  tabs.input = input
  assert.equal(letGoSent.length, 1, 'nothing more once nothing is pressed')

  // A read made while a saved password is being typed shows no part of it, on a page no password was typed in before:
  // where the field takes only some of it and the page copies that, and where the keyboard left a frame of another site for the page.
  let during = ''
  await load()
  await tab.executeJavaScript(`document.getElementById('pass').maxLength = 2
    document.getElementById('pass').oninput = (event) => { document.getElementById('name').value = event.target.value }; 0`)
  await focusOn('pass')
  typeOnce(async () => {}, async () => {
    assert.deepEqual(await values(), ['zq', 'zq'])
    during = await read()
  })
  await assert.rejects(signIn('zq-9', pageOrigin), refused)
  assert.match(during, /epsilon\n\[hidden\] \[hidden\] \[ \]/)
  during = ''
  await load()
  await tab.executeJavaScript(`document.getElementById('name').maxLength = 2
    document.getElementById('name').oninput = () => { document.getElementById('words').textContent = 'the page shows zq-8' }; 0`)
  await focusInOther('other-pass')
  tab.debugger.sendCommand = async (method: string, params?: object) => {
    tab.debugger.sendCommand = sendCommand
    await focusOn('name')
    const done = await sendCommand(method, params)
    for (let tries = 0; tries < 50 && (await values())[0] !== 'zq'; tries++) await new Promise((resolve) => setTimeout(resolve, 10))
    during = await read()
    return done
  }
  await assert.rejects(signIn('zq-8', otherOrigin), refused)
  assert.match(during, /^the page shows ••••\n\[hidden\] \[ \]/)

  // Nor does a read of another tab that began before the typing, when the site puts the password there meanwhile.
  await load()
  await focusOn('pass')
  const watching = tabs.open({ profileId: 'one', threadId: 'bot-home', session: { kind: 'bot', botId: 'helper' } })
  const watched = tabs.contents(watching)
  const watchedLoaded = once(watched, 'did-finish-load')
  tabs.navigate(watching, url)
  await watchedLoaded
  const runScript = watched.executeJavaScriptInIsolatedWorld.bind(watched)
  watched.executeJavaScriptInIsolatedWorld = async (...args) => {
    watched.executeJavaScriptInIsolatedWorld = runScript
    await signIn('later  5', pageOrigin)
    await watched.executeJavaScript(`document.getElementById('notes').value = 'later  5'; document.getElementById('rich').textContent = 'so later  5'`)
    return runScript(...args)
  }
  // Page text is read with its spaces collapsed, what a field holds as typed: both are dotted out.
  assert.match((await tabs.readText(watching))!.text, /epsilon\n\[•{8}\] \[ \]\nso •{7}$/)
  // The start of one at the end stays when the page ends there, and is dotted out where the read stopped at its node limit.
  await watched.executeJavaScript(`document.body.replaceChildren('see you later')`)
  assert.deepEqual(await tabs.readText(watching), { text: 'see you later', truncated: false })
  await watched.executeJavaScript(`document.body.replaceChildren(...Array.from({ length: 3998 }, () => document.createComment('')), 'see you later', '  5')`)
  assert.deepEqual(await tabs.readText(watching), { text: 'see you •••••', truncated: true })
  tabs.close(watching)

  // Enter in a frame of another site sends its form to the top page: it landed, so it is no failure.
  const sent = once(tab, 'did-finish-load')
  await focusInOther('other-search')
  await tabs.input(id, tabs.documentVersion(id), { kind: 'key', key: 'Enter' })
  await sent
  assert.ok(tab.getURL().endsWith('/sent?'), `the form went to the top page (${tab.getURL()})`)

  // A new document starts a higher generation, even on the same kind of field.
  const before = (await tabs.focus(id))!
  await load()
  await focusOn('name')
  const after = (await tabs.focus(id))!
  assert.equal(after.kind, 'text')
  assert.ok(after.generation > before.generation)
  // It reads what is typed again too.
  await tabs.input(id, tabs.documentVersion(id), { kind: 'text', text: 'Gate 6' }, undefined, after.generation)
  assert.match(await read(), /\[Gate 6\]/)

  tabs.close(id)
  site.close()
  app.exit(0)
}).catch((error) => {
  console.error(error)
  app.exit(1)
})
