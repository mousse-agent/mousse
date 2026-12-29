import { Component, createContext, memo, useContext, useMemo, type ComponentProps, type ReactNode } from 'react'
import type { Element } from 'hast'
import ReactMarkdown, { type Components, type ExtraProps } from 'react-markdown'
import rehypeRaw from 'rehype-raw'
import rehypeSanitize from 'rehype-sanitize'
import remarkGfm from 'remark-gfm'
import type { PluggableList } from 'unified'
import { CodeBlockCopyButton } from 'streamdown'
import { CodeBlock } from '../chat/components/agent-elements/code-block'
import { mermaidRenderer } from '../chat/components/agent-elements/markdown-mermaid'
import { emojiByName, useEmoji } from '../lib/emojiSearch'
import { AlertTriangle, CircleAlert, Info, Lightbulb } from '../lib/icons'
import { mayContainMath } from '../markdown/math/math-detect'
import { readMathClass } from '../markdown/math/math-markup'
import { MathBlock, MathInline } from '../markdown/math/MathView'
import { remarkMousseMath } from '../markdown/math/remark-mousse-math'
import { useRenderMath } from '../markdown/math/renderMathSetting'
import { InLinkContext, RemarkImage, RemarkVideo, useAttachedVideo } from './PullRequestMedia'
import { REMARK_HTML, breakLines, mayHoldEmojiCodes, rehypePlainFormatting, rehypeRemark, textOf } from './pullRequestMarkdownTree'
import { useKept } from './pullRequestPanelMemory'
import { openExternalUrl, remarkLink, type RemarkLink, type RemarkPage } from './pullRequestPanelLogic'
import { taskAt } from './pullRequestTasks'

/** The page the remarks shown are on, and what a click on one of their links does; without it links go to the person's browser. */
export interface RemarkLinks extends RemarkPage {
  onOpen: (link: RemarkLink) => void
}

export const RemarkLinksContext = createContext<RemarkLinks | null>(null)

/** The text drawn and what ticks a box of it, by where its item starts there; null where it is only read. */
export const TaskTicksContext = createContext<{ text: string; onTick: (at: number, done: boolean) => void } | null>(null)

function TaskBox({ node, checked }: { node?: Element; checked?: boolean }) {
  const ticks = useContext(TaskTicksContext)
  const at = node?.properties.dataTask as number | undefined
  const task = ticks && at !== undefined ? taskAt(ticks.text, at) : null
  return (
    <input
      type="checkbox"
      aria-label={task?.words}
      checked={checked === true}
      disabled={!task}
      onChange={(event) => ticks?.onTick(at!, event.target.checked)}
    />
  )
}

/** The name of the remark drawn, unique in the panel: what is open in it is remembered under it. */
const RemarkNameContext = createContext('')

function RemarkAnchor({ href, title, children }: { href?: string; title?: string; children?: ReactNode }) {
  const links = useContext(RemarkLinksContext)
  const link = remarkLink(href, links)
  // Anything that leads to no page and no file (a script, a mail link) is only text.
  if (!link) return <span>{children}</span>
  return (
    <a
      href={link.url}
      title={title}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(event) => {
        event.preventDefault()
        if (links && !event.ctrlKey && !event.metaKey) links.onOpen(link)
        else openExternalUrl(link.url)
      }}
    >
      <InLinkContext.Provider value={true}>{children}</InLinkContext.Provider>
    </a>
  )
}

/** The address of an attached file on its own: a video plays there, any other file is a link. */
function AttachedFile({ href, children }: { href?: string; children?: ReactNode }) {
  return useAttachedVideo(href) ? <RemarkVideo src={href} /> : <RemarkAnchor href={href}>{children}</RemarkAnchor>
}

const NOTES = {
  note: { title: 'Note', icon: Info },
  tip: { title: 'Tip', icon: Lightbulb },
  important: { title: 'Important', icon: CircleAlert },
  warning: { title: 'Warning', icon: CircleAlert },
  caution: { title: 'Caution', icon: AlertTriangle }
}

function Quote({ node, children }: { node?: Element; children?: ReactNode }) {
  const kind = node?.properties.dataNote as keyof typeof NOTES | undefined
  if (!kind) return <blockquote>{children}</blockquote>
  const { title, icon: Glyph } = NOTES[kind]
  return (
    <div className="pr-panel-callout" data-kind={kind} role="note" aria-label={title}>
      <Glyph size={16} strokeWidth={1.8} aria-hidden="true" />
      <div>
        <p className="pr-panel-callout-title">{title}</p>
        {children}
      </div>
    </div>
  )
}

/** A foldable part, still open when the panel comes back. */
function Details({ node, children }: { node?: Element; children?: ReactNode }) {
  const remark = useContext(RemarkNameContext)
  const [open, setOpen] = useKept(`details:${remark}:${String(node?.properties.dataPlace)}`, node?.properties.open === true)
  return <details open={open} onToggle={(event) => { if (event.target === event.currentTarget) setOpen(event.currentTarget.open) }}>{children}</details>
}

const Diagram = mermaidRenderer.component

/** A block of code as chat draws it: coloured, with Copy; a diagram or a formula is drawn from it. */
function Fence({ node, children }: { node?: Element; children?: ReactNode }) {
  const code = node?.children.find((child): child is Element => child.type === 'element' && child.tagName === 'code')
  if (!code) return <pre>{children}</pre>
  const text = textOf(code).replace(/\n$/, '')
  const language = String((code.properties.className as string[] | undefined)?.[0] ?? '').replace(/^language-/, '')
  if (language === 'math') return <MathBlock code={text} isIncomplete={false} language="math" meta={String(code.properties.metastring ?? '')} />
  return (
    <div className="an-markdown pr-panel-code">
      {language === 'mermaid'
        ? <Diagram code={text} isIncomplete={false} language="mermaid" />
        : <CodeBlock code={text} language={language}><CodeBlockCopyButton code={text} /></CodeBlock>}
    </div>
  )
}

const components: Components = {
  a: ({ node, href, title, children }) => (node?.properties.dataAttached
    ? <AttachedFile href={href}>{children}</AttachedFile>
    : <RemarkAnchor href={href} title={title}>{children}</RemarkAnchor>),
  img: ({ node, src, alt, width, height }) => (
    <RemarkImage
      src={typeof src === 'string' ? src : undefined}
      alt={alt}
      width={width}
      height={height}
      dark={node?.properties.dataDark as string | undefined}
      light={node?.properties.dataLight as string | undefined}
    />
  ),
  video: ({ node, src, width }) => {
    const source = node?.children.find((child): child is Element => child.type === 'element' && child.tagName === 'source')
    return <RemarkVideo src={typeof src === 'string' ? src : source?.properties.src as string | undefined} width={width} />
  },
  code: ({ className, children }: ComponentProps<'code'> & ExtraProps) => {
    const math = readMathClass(className)
    return math ? <MathInline tex={String(children ?? '')} display={math.display} delimiter={math.delimiter} /> : <code>{children}</code>
  },
  input: TaskBox,
  pre: Fence,
  blockquote: Quote,
  details: Details,
  table: ({ children }) => <div className="pr-panel-table"><table>{children}</table></div>
}

const remarkLines = () => breakLines
const remarkPlugins: PluggableList = [remarkGfm, remarkLines]
const remarkPluginsWithMath: PluggableList = [remarkGfm, [remarkMousseMath, { backslash: false }], remarkLines]

/** A text that can't be read as Markdown (thousands of parts in each other) shows as it was typed, and the rest of the page with it. */
class AsTyped extends Component<{ text: string; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    return this.state.failed ? <p className="pr-panel-as-typed">{this.props.text}</p> : this.props.children
  }
}

/** The words of a description, review or comment, as the host shows them. `name` is unique in the panel. */
export const PullRequestMarkdown = memo(function PullRequestMarkdown({ text, name = '' }: { text: string; name?: string }) {
  const page = useContext(RemarkLinksContext)
  const math = useRenderMath() && mayContainMath(text)
  const emoji = useEmoji(mayHoldEmojiCodes(text))
  const rehypePlugins = useMemo((): PluggableList => [
    rehypePlainFormatting,
    rehypeRaw,
    [rehypeSanitize, REMARK_HTML],
    [rehypeRemark, { page, emoji: emoji.length > 0 ? emojiByName(emoji) : null, math }]
  ], [page, emoji, math])
  return (
    <RemarkNameContext.Provider value={name}>
      <div className="pr-panel-markdown">
        <AsTyped key={text} text={text}>
          <ReactMarkdown remarkPlugins={math ? remarkPluginsWithMath : remarkPlugins} rehypePlugins={rehypePlugins} components={components}>
            {text}
          </ReactMarkdown>
        </AsTyped>
      </div>
    </RemarkNameContext.Provider>
  )
})
