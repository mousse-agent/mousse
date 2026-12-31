import { Component, createContext, isValidElement, memo, useContext, useMemo, type ReactNode } from 'react'
import type { Nodes, Parent, PhrasingContent, Root, RootContent } from 'mdast'
import { defaultRemarkPlugins, type Components } from 'streamdown'
import { groupNames, splitNames, type GroupNames } from '../../../shared/groupNames'
import { groupLine, groupMarkdown, TURNS } from '../../../shared/groupWords'
import type { GroupInfo } from '../../../shared/groups'
import { Markdown, plainMarkdown, restoreMousseHref } from '../../chat/components/agent-elements/markdown'
import { threadLinkLabel } from '../../chat/components/agent-elements/link-label-view'
import { useLinkClick } from '../../hooks/useLinkClick'
import { classifyLink } from '../../utils/chatLinks'
import { WithSentQuotes } from '../QuotePill'
import { ThreadChip } from '../ThreadChip'
import { GroupChip } from './GroupFace'
import type { GroupPeople } from './GroupWho'
import { namesIn, type MessageNames } from './groupMentions'

/**
 * A Group's messages come from other people and their bots, so their Markdown draws less than a thread's: words, lists,
 * tables, code and links to websites. Showing one asks nothing of the internet: no picture, no site's icon.
 */

/** Deeper than anybody nests lists and quotes. The app cannot draw thousands of levels, which a message has room for. */
const DEEPEST = 40

const words = (value: string) => ({ type: 'text', value }) as const
/** Where a link goes that stands for words which may name somebody. Only the message knows whom (`Names`), and its Markdown is read without it. */
const NAMES = '/__mousse_names__'
const mayName = (value: string): PhrasingContent => (value.includes('@') ? { type: 'link', url: NAMES, children: [words(value)] } : words(value))
const isSite = (address: string) => classifyLink(address).kind === 'web'

/** How many characters a mark takes, where this one is a name, a path, a sum or "about" and not a mark. */
function notMeant(node: Nodes, source: string): number {
  if (node.type !== 'emphasis' && node.type !== 'strong' && node.type !== 'delete') return 0
  const from = node.position!.start.offset!
  const written = source.slice(from, node.position!.end.offset)
  const mark = node.type === 'strong' || written.startsWith('~~') ? 2 : 1
  const before = source[from - 1] ?? ''
  return (node.type === 'delete' && mark === 1) || // 3~4 days, 5~6
    /[\p{L}\p{N}]/u.test(before) || // 5*3*2
    (before === '/' && (written[0] === '_' || !/[\p{L}\p{N}]/u.test(written[mark]!))) || // src/*.ts, test/*.ts
    (/^_+\w+$/.test(written) && (mark === 2 || written.slice(1, -1).includes('_'))) // __init__.py
    ? mark
    : 0
}

/** Runs on a message's parsed Markdown: what was not meant as a mark is words again, a picture is a link to it, and a link to anything but a website or a thread its words. */
const asTyped = () => (tree: Root, file: { value: unknown }) => {
  const source = String(file.value)
  const written = ({ position }: Nodes) => source.slice(position?.start.offset, position?.end.offset)
  const read = (parent: Parent, inLink = false, depth = 0): Parent['children'] => {
    if (depth > DEEPEST) throw new Error('A message is nested too deep to draw')
    return parent.children.flatMap((node): RootContent[] => {
      const link = inLink || node.type === 'link' || node.type === 'linkReference'
      if ('children' in node) node.children = read(node as Parent, link, depth + 1) as never
      if ('value' in node) node.value = node.value.replace(TURNS, '')
      const mark = notMeant(node, source)
      if (mark) {
        const typed = words(written(node).slice(0, mark))
        return [typed, ...(node as Parent).children, typed]
      }
      switch (node.type) {
        case 'text': {
          // Markdown drops the room before a line, and an arm of ¯\_(ツ)_/¯.
          const lines = written(node)
          if (parent.type === 'paragraph' && lines.replace(/\n[ \t]+/g, '\n') === node.value)
            node.value = lines.replace(/\n[ \t]+/g, (room) => room.replace(/\t/g, '    ').replace(/ /g, '\u00a0'))
          node.value = node.value.replace('¯_(', '¯\\_(')
          return [inLink ? node : mayName(node.value)]
        }
        case 'break':
          return [words('\n')]
        case 'link':
          return isSite(node.url) || classifyLink(restoreMousseHref(node.url)).kind === 'thread' ? [node] : node.children
        case 'image':
          return inLink || !isSite(node.url) ? [words(node.alt || node.url)] : [{ type: 'link', url: node.url, children: [words(node.alt || node.url)] }]
        case 'imageReference':
          return inLink ? [words(node.alt || node.identifier)] : [{ ...node, type: 'linkReference', children: [words(node.alt || node.identifier)] }]
        case 'footnoteReference':
          return [words(written(node))]
        // A line such as `[note]: tomorrow` would show nothing: it is words, and still the address of what refers to it.
        case 'definition':
        case 'footnoteDefinition': {
          const line = { type: 'paragraph' as const, children: [mayName(written(node).replace(TURNS, ''))] }
          return node.type === 'definition' ? [node, line] : [line]
        }
        default:
          return [node]
      }
    })
  }
  tree.children = read(tree) as RootContent[]
}

function textOf(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isValidElement<{ children?: ReactNode }>(node)) return textOf(node.props.children)
  return typeof node === 'string' ? node : ''
}

/** Whether a link's own words are its address, so they say where it goes. */
function isAddress(text: string, { href, host, username }: URL): boolean {
  const same = (a: string) => a.replace(/^https?:\/\/|\/$/gi, '')
  return !username && text.toLowerCase().includes(host) && same(text) === same(href)
}

const NamesContext = createContext<{ names: GroupNames; group: GroupPeople } | undefined>(undefined)

/** Words, with the chip of each bot and person that the message names in place of their `@name`. */
function Names({ children }: { children?: ReactNode }) {
  const named = useContext(NamesContext)
  if (!named) return <>{children}</>
  return splitNames(textOf(children), named.names).map((piece, i) => (typeof piece === 'string' ? piece : <GroupChip key={i} id={piece.id} group={named.group} />))
}

/** A message's words with whom it names. One whose name is not in them comes after them. */
function Named({ text, by, group: { groupId, myMemberId, members, bots }, children }: { text: string; by: MessageNames; group: GroupPeople; children: ReactNode }) {
  const named = useMemo(() => {
    const { everyone } = by
    const names = groupNames(text, namesIn(by), [
      ...bots.map((b) => ({ id: b.botId, name: b.name })),
      ...members.map((m) => ({ id: m.memberId, name: m.name })),
      ...(everyone ? [{ id: everyone, name: everyone }] : [])
    ])
    return names && { names, group: { groupId, myMemberId, members, bots } }
  }, [text, by, groupId, myMemberId, members, bots])
  return (
    <NamesContext value={named}>
      {children}
      {!!named?.names.after.length && <span className="group-names-after">{named.names.after.map((id) => <GroupChip key={id} id={id} group={named.group} />)}</span>}
    </NamesContext>
  )
}

/** A link to a website, with where it goes after its words. Any other one does nothing here: only its words show. */
function GroupLink({ href, children }: { href?: string; children?: ReactNode }) {
  const follow = useLinkClick()
  if (href === NAMES) return <Names>{children}</Names>
  const route = classifyLink(href ?? '')
  if (route.kind !== 'web') return <>{children}</>
  const url = new URL(route.url)
  return (
    <a className="an-md-link" href={url.href} title={url.href} data-site={isAddress(textOf(children), url) ? undefined : url.host} onClick={(event) => follow(url.href, event)}>
      {children}
    </a>
  )
}

/** In the person's own words a thread they tagged is its chip. A link from someone else is of a thread not on this account. */
function OwnLink({ href, children }: { href?: string; children?: ReactNode }) {
  const address = restoreMousseHref(href ?? '')
  const route = classifyLink(address)
  if (route.kind === 'thread') return <ThreadChip threadId={route.threadId} label={threadLinkLabel(address, children)} />
  return <GroupLink href={href}>{children}</GroupLink>
}

// Kept for the module's life (see `Markdown`).
const REMARK = [...Object.values(defaultRemarkPlugins), asTyped]
const THEIRS: Partial<Components> = { ...plainMarkdown, a: ({ href, children }) => <GroupLink href={href}>{children}</GroupLink> }
const OWN: Partial<Components> = { ...plainMarkdown, a: ({ href, children }) => <OwnLink href={href}>{children}</OwnLink> }

/** A message that cannot be drawn shows as typed, so nobody can write one that takes the channel away from the others. */
class Drawn extends Component<{ typed: string; children: ReactNode }, { failed: boolean }> {
  override state = { failed: false }
  static getDerivedStateFromError() {
    return { failed: true }
  }
  override render() {
    return this.state.failed ? this.props.typed.replace(TURNS, '') : this.props.children
  }
}

const Words = memo(function Words({ text, own }: { text: string; own: boolean }) {
  return (
    <Drawn key={text} typed={text}>
      <Markdown content={text} person math={false} remarkPlugins={REMARK} components={own ? OWN : THEIRS} className="an-code-scroll" />
    </Drawn>
  )
})

/** What may be a mark, an address or a paragraph. Most messages have none and are their own words, which cost nothing to read. */
const MARKED = /[*_~`[\]<>|#&\\@\u202a-\u202e\u2066-\u2069]|:\/\/|www\.|\n[ \t]*\n|^[ \t]*(?:[-+=]|\d+[.)])|^[ \t]/im

type Said = { text: string; by: 'me' | 'person' | 'bot'; onShowQuote?: (quote: string) => void }

function Said({ text, by, onShowQuote }: Said) {
  if (!MARKED.test(text)) return text
  const marked = groupMarkdown(text)
  if (marked === undefined) return <Names>{text.replace(TURNS, '')}</Names>
  const draw = (part: string) => <Words text={part} own={by === 'me'} />
  return by === 'bot' ? draw(marked) : <WithSentQuotes text={marked} render={draw} words={groupLine} onShowQuote={onShowQuote} />
}

/**
 * What a message says, with whom it names (`named`) as chips. In a person's, each quote it answers
 * is a pill; `onShowQuote` shows where it is from.
 */
export function GroupMessageText({ named, group, ...said }: Said & { named?: MessageNames; group: GroupPeople }) {
  const words = <Said {...said} />
  return named && namesIn(named).length ? <Named text={said.text} by={named} group={group}>{words}</Named> : words
}
