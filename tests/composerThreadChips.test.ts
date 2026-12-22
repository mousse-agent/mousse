import { afterEach, describe, expect, it } from 'vitest'
import { chipThreadLinks, expandThreadChips, findThreadChips, threadChipLabel, threadChipTokenFor, type ThreadChipLabel, type ThreadChipRegistry } from '../src/renderer/lib/composerThreadChips'
import { NO_COMPUTERS, useComputersStore } from '../src/renderer/lib/computers'
import { useAppStore } from '../src/renderer/stores/appStore'
import type { NodeId } from '../src/shared/net'
import type { ComputerId } from '../src/shared/ref'
import type { Thread } from '../src/shared/types'

/**
 * A thread link in the composer's text becomes a stand-in token the backdrop draws as the thread's chip; the text that is
 * sent, copied or saved gets the exact link back.
 */

const listed: Record<string, ThreadChipLabel> = {
  'thread-b': { title: 'Design notes' },
  'thread-c': { title: 'Design notes' },
  'nod_0123456789abcdefghjkmnpqrs:thread-r': { title: 'Remote work', computer: 'Studio Mac' }
}

function chip(text: string, within?: { start: number; end: number }) {
  const registry: ThreadChipRegistry = new Map()
  const register = (link: string, label: ThreadChipLabel) => {
    const token = threadChipTokenFor(link, label, registry)
    registry.set(token, link)
    return token
  }
  const result = chipThreadLinks(text, (id) => listed[id] ?? null, register, within)
  return { ...result, registry, spans: findThreadChips(result.value, registry) }
}

/** `text` with its links as chips, registered in `registry`. */
function chipThreadLinksInto(text: string, registry: ThreadChipRegistry): string {
  return chipThreadLinks(text, (id) => listed[id] ?? null, (link, label) => {
    const token = threadChipTokenFor(link, label, registry)
    registry.set(token, link)
    return token
  }).value
}

describe('thread links in the composer', () => {
  it.each([
    ['a listed thread', 'see mousse://thread/thread-b now', ['thread-b']],
    ['a thread of another computer', 'see mousse://thread/nod_0123456789abcdefghjkmnpqrs:thread-r', ['nod_0123456789abcdefghjkmnpqrs:thread-r']],
    ['a trailing slash, kept on send', 'mousse://thread/thread-b/', ['thread-b']],
    ['a thread this computer cannot find', 'see mousse://thread/thread-gone', []],
    ['a link in inline code', 'run `mousse://thread/thread-b` here', []],
    ['a Markdown link target', '[notes](mousse://thread/thread-b)', []],
    ['two threads with the same title', 'mousse://thread/thread-b and mousse://thread/thread-c', ['thread-b', 'thread-c']]
  ])('%s', (_case, text, chipped) => {
    const { value, registry, spans } = chip(text)
    expect(spans.map((span) => span.threadId)).toEqual(chipped)
    expect(new Set(spans.map((span) => span.token)).size).toBe(spans.length)
    // What is sent is the text as written.
    expect(expandThreadChips(value, registry)).toBe(text)
  })

  it.each([
    ['a word', 'How do you fix this?', 'mousse://thread/thread-b How do you fix this?'],
    ['a colon and a word', ':x', 'mousse://thread/thread-b :x'],
    ['another chip', 'mousse://thread/thread-c', 'mousse://thread/thread-b mousse://thread/thread-c'],
    ['punctuation', '? and more', 'mousse://thread/thread-b? and more']
  ])('text typed right after a chip (%s) is sent apart from its link only when it would run into it', (_case, typed, sent) => {
    const { value: first, registry } = chip('mousse://thread/thread-b')
    const second = typed.startsWith('mousse://') ? chipThreadLinksInto(typed, registry) : typed
    expect(expandThreadChips(first + second, registry)).toBe(sent)
  })
})

/** Copy reference names a thread's computer by its own id (`cmp_…`); the window lists that computer by another (`nod_…`). */
describe('what the chip for a copied reference says', () => {
  const HERE = `cmp_${'h'.repeat(26)}`
  const THERE = `cmp_${'t'.repeat(26)}`
  const [STUDIO, LAPTOP] = [`nod_${'s'.repeat(26)}`, `nod_${'p'.repeat(26)}`]
  const at = '2026-12-23T10:00:00.000Z'
  const thread = (id: string, name: string, node?: string) => ({ id, name, node, createdAt: at, updatedAt: at, startedAt: at, order: 0 }) as Thread

  afterEach(() => {
    useAppStore.setState(useAppStore.getInitialState())
    useComputersStore.setState(NO_COMPUTERS)
  })

  it.each([
    ['a thread of another computer', `${THERE}:remote`, { title: 'Remote work', computer: 'Studio Mac' }],
    ['a thread of this computer', `${HERE}:local`, { title: 'Local work' }],
    ['a thread no computer lists', `${THERE}:gone`, null],
    ['an id two computers list, which could be either', `${THERE}:twice`, null]
  ])('%s', (_case, reference, label) => {
    useAppStore.setState({
      threads: [
        thread('local', 'Local work'), thread(`${STUDIO}:remote`, 'Remote work', STUDIO),
        thread(`${STUDIO}:twice`, 'Same id', STUDIO), thread(`${LAPTOP}:twice`, 'Same id', LAPTOP)
      ]
    })
    useComputersStore.setState({
      loaded: true, selfComputer: HERE as ComputerId,
      byNode: { [STUDIO]: { node: STUDIO as NodeId, name: 'Studio Mac', online: true }, [LAPTOP]: { node: LAPTOP as NodeId, name: 'Laptop', online: true } }
    })
    expect(threadChipLabel(reference)).toEqual(label)
  })
})
