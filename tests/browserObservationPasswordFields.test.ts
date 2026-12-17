/**
 * Which parts of a page an observation treats as a password field, with Chromium scripted. A password field's text, and
 * the mask under it, is never listed; nothing else is hidden:
 * - a web component host with `type="password"` (Shoelace, Material, Ionic) keeps its inner field's "Show password"
 *   button listed: only the inner input is a password field;
 * - `autocomplete="new-password"` on a form or an ordinary field hides nothing; `current-password` on an input does;
 * - a password field remembered on one page is not remembered on the next page of the tab (node ids start again);
 * - a field whose value is all `*` (a wildcard search) is an ordinary field;
 * - a button that wraps a password field and takes its mask into its name keeps its words without the mask.
 * The real browsers run the reads in `platformBrowserWorker.passwordReads.test.ts` and `attachedFormFixes-electron.test.ts`.
 */
import { EventEmitter } from 'node:events'
import { describe, expect, it } from 'vitest'
import type { CdpTransport } from '../src/browser-worker/cdp/transport'
import { collectStructuredObservation } from '../src/browser-worker/observation/collect'

class ScriptedCdp extends EventEmitter implements CdpTransport {
  connected = true
  constructor(private readonly handlers: Record<string, (params: Record<string, unknown>) => unknown>) { super() }
  async send<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const handler = this.handlers[method]
    return (handler ? await handler(params) : {}) as T
  }
}

/** One node of a page: its accessibility role and name, its tag and attributes, and the nodes under it. */
interface PageNode { id: number; role: string; name?: string; value?: string; tag?: string; attrs?: Record<string, string>; children?: PageNode[] }

/** A page as Chromium gives it: its accessibility tree, and a layout box for every node with its tag and attributes. */
function page(root: PageNode) {
  const nodes: PageNode[] = []
  const walk = (node: PageNode) => { nodes.push(node); node.children?.forEach(walk) }
  walk(root)
  const strings: string[] = ['visible', 'block', '1', 'auto']
  const string = (text: string) => { const at = strings.indexOf(text); return at >= 0 ? at : strings.push(text) - 1 }
  const ax = nodes.map((node) => ({
    nodeId: String(node.id), role: { value: node.role }, backendDOMNodeId: node.id,
    ...(node.name !== undefined ? { name: { value: node.name } } : {}),
    ...(node.value !== undefined ? { value: { value: node.value } } : {}),
    childIds: (node.children ?? []).map((child) => String(child.id))
  }))
  const snapshot = {
    strings,
    documents: [{
      nodes: {
        backendNodeId: nodes.map((node) => node.id),
        nodeName: nodes.map((node) => string(node.tag ?? 'DIV')),
        attributes: nodes.map((node) => Object.entries(node.attrs ?? {}).flatMap(([key, value]) => [string(key), string(value)]))
      },
      layout: {
        nodeIndex: nodes.map((_, index) => index),
        bounds: nodes.map((_, index) => index === 0 ? [0, 0, 1280, 720] : [10, 10 + index * 20, 300, 18]),
        styles: nodes.map(() => [0, 1, 2, 3])
      }
    }]
  }
  return { ax, snapshot }
}

/** Reads `root` through one connection and page session, as the document `loaderId`. */
function observe(cdp: { pages: Array<ReturnType<typeof page>> ; loaderIds: string[] }) {
  let read = 0
  const current = () => cdp.pages[Math.min(read, cdp.pages.length - 1)]!
  const loader = () => cdp.loaderIds[Math.min(read, cdp.loaderIds.length - 1)]!
  const transport = new ScriptedCdp({
    'Page.getLayoutMetrics': () => ({ cssLayoutViewport: { clientWidth: 1280, clientHeight: 720, pageX: 0, pageY: 0 } }),
    'Runtime.evaluate': (params) => ({ result: { value: params.expression === 'window.devicePixelRatio' ? 1 : 'Sign in' } }),
    'Page.getFrameTree': () => ({ frameTree: { frame: { id: 'main', loaderId: loader(), url: 'https://fixture.test/' } } }),
    'Accessibility.getFullAXTree': () => ({ nodes: current().ax }),
    'DOMSnapshot.captureSnapshot': () => current().snapshot
  })
  return async () => {
    const collected = await collectStructuredObservation(transport, 'tab', { visibleOnly: false })
    read += 1
    return collected.elements
  }
}

const listed = (elements: Array<{ role?: string; name?: string; text?: string; states: string[] }>) =>
  elements.filter((element) => element.role !== 'RootWebArea').map((element) => `${element.role}:${element.name ?? ''}${element.text ? `=${element.text}` : ''}${element.states.includes('secret') ? ' (secret)' : ''}`)

describe('an observation hides a password field\'s text and nothing else', () => {
  it('a component host with type=password keeps its Show password button; only its inner input is a password field', async () => {
    const host = page({
      id: 1, role: 'RootWebArea', name: 'Sign in', tag: 'HTML', children: [{
        id: 2, role: 'generic', tag: 'SL-INPUT', attrs: { type: 'password' }, children: [
          { id: 3, role: 'textbox', name: 'Password', tag: 'INPUT', attrs: { type: 'password' }, children: [{ id: 4, role: 'StaticText', name: '••••••••' }] },
          { id: 5, role: 'button', name: 'Show password', tag: 'BUTTON' }
        ]
      }]
    })
    const read = observe({ pages: [host], loaderIds: ['l1'] })
    const elements = listed(await read())
    expect(elements).toContain('button:Show password')
    expect(elements).toContain('textbox:Password (secret)')
    expect(elements.join('\n')).not.toContain('•')
    // Read again (the host and its input now remembered as read): still there.
    expect(listed(await read())).toContain('button:Show password')
  })

  it.each([
    ['a form with autocomplete=new-password keeps every field in it', { id: 2, role: 'form', name: 'Address', tag: 'FORM', attrs: { autocomplete: 'new-password' }, children: [
      { id: 3, role: 'textbox', name: 'Street', value: '12 Main St', tag: 'INPUT', attrs: { type: 'text' } },
      { id: 4, role: 'button', name: 'Save', tag: 'BUTTON' }
    ] }, ['form:Address', 'textbox:Street=12 Main St', 'button:Save']],
    ['an ordinary field with autocomplete=new-password is not a password field', { id: 2, role: 'textbox', name: 'Street', value: '12 Main St', tag: 'INPUT', attrs: { type: 'text', autocomplete: 'new-password' } }, ['textbox:Street=12 Main St']],
    ['a text input with autocomplete=current-password is one (a password shown as text)', { id: 2, role: 'textbox', name: 'Code', value: 'Hn2Ys6Dq', tag: 'INPUT', attrs: { type: 'text', autocomplete: 'current-password' }, children: [{ id: 3, role: 'StaticText', name: 'Hn2Ys6Dq' }] }, ['textbox:Code (secret)']],
    ['a field whose value is all * (a wildcard search) is an ordinary field', { id: 2, role: 'searchbox', name: 'Search', value: '***', tag: 'INPUT', attrs: { type: 'search' } }, ['searchbox:Search=***']]
  ])('%s', async (_case, part, expected) => {
    const read = observe({ pages: [page({ id: 1, role: 'RootWebArea', name: 'Form', tag: 'HTML', children: [part as PageNode] })], loaderIds: ['l1'] })
    expect(listed(await read())).toEqual(expected)
    expect(listed(await read())).toEqual(expected)
  })

  it('a password field remembered on one page is not on the next page of the tab, where its node id names a landmark', async () => {
    const signIn = page({ id: 1, role: 'RootWebArea', name: 'Sign in', tag: 'HTML', children: [{ id: 7, role: 'textbox', name: 'Password', tag: 'INPUT', attrs: { type: 'password' } }] })
    const next = page({ id: 1, role: 'RootWebArea', name: 'Shop', tag: 'HTML', children: [{ id: 7, role: 'textbox', name: 'Search the shop', value: 'shoes', tag: 'INPUT', attrs: { type: 'text' }, children: [{ id: 8, role: 'StaticText', name: 'shoes' }] }] })
    const read = observe({ pages: [signIn, next], loaderIds: ['l1', 'l2'] })
    expect(listed(await read())).toEqual(['textbox:Password (secret)'])
    expect(listed(await read())).toEqual(['textbox:Search the shop=shoes', 'StaticText:shoes'])
  })

  it('a password field shown as text after Show password stays one in the same document', async () => {
    const before = page({ id: 1, role: 'RootWebArea', name: 'Sign in', tag: 'HTML', children: [{ id: 7, role: 'textbox', name: 'Passphrase', tag: 'INPUT', attrs: { type: 'password' }, children: [{ id: 8, role: 'StaticText', name: '••••••••' }] }] })
    const shown = page({ id: 1, role: 'RootWebArea', name: 'Sign in', tag: 'HTML', children: [{ id: 7, role: 'textbox', name: 'Passphrase', value: 'Bw4Xk7Mz', tag: 'INPUT', attrs: { type: 'text' }, children: [{ id: 8, role: 'StaticText', name: 'Bw4Xk7Mz' }] }] })
    const read = observe({ pages: [before, shown], loaderIds: ['l1', 'l1'] })
    await read()
    expect(listed(await read())).toEqual(['textbox:Passphrase (secret)'])
  })

  it('a button wrapping a password field keeps its words, without the field\'s mask in its name', async () => {
    const wrapped = page({ id: 1, role: 'RootWebArea', name: 'Unlock', tag: 'HTML', children: [{ id: 2, role: 'button', name: 'Unlock with ••••••••', tag: 'BUTTON', children: [
      { id: 3, role: 'textbox', name: 'PIN', tag: 'INPUT', attrs: { type: 'password' } }
    ] }, { id: 4, role: 'StaticText', name: 'Card •••• 4242' }] })
    const elements = listed(await observe({ pages: [wrapped], loaderIds: ['l1'] })())
    expect(elements).toContain('button:Unlock with')
    // The page's own bullets, not a password field's, stay.
    expect(elements).toContain('StaticText:Card •••• 4242')
  })
})
