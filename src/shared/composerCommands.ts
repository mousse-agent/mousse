import type { ChatReference } from './chatReferences'
import type { SkillDescriptor } from './integrations'
import { parseSecform, SECFORM_COMMAND } from './secform'

/** Whether a command takes text after its name: never, if given, or always. */
export type ComposerCommandArgument = 'none' | 'optional' | 'required'

export interface ComposerCommandDef {
  name: string
  /** The one-line hint the `/` picker shows. */
  description: string
  category: string
  argument: ComposerCommandArgument
  aliases?: string[]
  argsHint?: string
  /** Only the desktop composer runs it; other devices are not offered it. */
  desktopOnly?: boolean
}

/**
 * The slash commands the chat composer suggests. The composer handles each itself before a
 * message is sent (`renderer/lib/slashCommands.ts`); `composer.options` offers the ones other
 * devices can run.
 */
export const COMPOSER_COMMANDS: ComposerCommandDef[] = [
  { name: 'new', description: 'Start a new thread', category: 'Session', argument: 'optional', argsHint: '[title]' },
  { name: 'clear', description: 'Start a fresh session in this thread', category: 'Session', argument: 'none', desktopOnly: true },
  { name: 'compact', description: 'Summarize the context now', category: 'Session', argument: 'optional', argsHint: '[focus]', desktopOnly: true },
  { name: 'fork', description: 'Fork this thread into a new one', category: 'Session', argument: 'none', desktopOnly: true },
  { name: 'sidechat', description: 'Ask on the side in a new side chat', category: 'Session', argument: 'optional', argsHint: '[question]', desktopOnly: true },
  { name: 'rename', description: 'Rename this thread', category: 'Session', argument: 'optional', argsHint: '<title>', desktopOnly: true },
  { name: 'archive', description: 'Archive this thread', category: 'Session', argument: 'none', desktopOnly: true },
  // A command of its own and not an alias: Enter runs only a command typed by its name.
  { name: 'settle', description: 'Archive this thread', category: 'Session', argument: 'none', desktopOnly: true },
  { name: 'usage', description: 'Open subscription usage', category: 'Info', argument: 'none' },
  { name: 'stop', description: 'Stop the running turn', category: 'Session', argument: 'optional' },
  { name: 'goal', description: 'Keep working until a goal is met', category: 'Session', argument: 'optional', argsHint: '[what done looks like | clear]', desktopOnly: true },
  { name: 'steer', description: 'Inject guidance mid-turn (after the next tool call)', category: 'Session', argument: 'required', argsHint: '<prompt>' },
  { name: 'skills', description: 'Pick a skill to use as the chat mode', category: 'Session', argument: 'optional', argsHint: '[filter]' },
  { name: SECFORM_COMMAND, description: 'Share secrets securely', category: 'Session', argument: 'optional', argsHint: '[n]', desktopOnly: true }
]

/** `/secform`'s row while its fields are typed: it says what the form will open with, read here, never by a model. */
export function secformSuggestion(input: string): ComposerCommandDef | null {
  if (!/^\/secform\s/i.test(input) || input.includes('\n')) return null
  const command = COMPOSER_COMMANDS.find((entry) => entry.name === SECFORM_COMMAND)!
  const fields = parseSecform(input)?.fields ?? []
  const labels = fields.map((field) => field.label).filter(Boolean)
  const description = labels.length
    ? `Opens a form for ${labels.join(', ')}`
    : fields.length > 1 ? `Opens a form with ${fields.length} fields` : command.description
  return { ...command, description }
}

/** A composer value that names a known command: `/name` and the text after it, trimmed. */
export interface ParsedComposerCommand {
  command: ComposerCommandDef
  argument: string
}

/** The known command a composer value starts with, or null for ordinary text. Names match in any case. */
export function parseComposerCommand(text: string): ParsedComposerCommand | null {
  const match = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim())
  if (!match) return null
  const name = match[1].toLowerCase()
  const command = COMPOSER_COMMANDS.find((entry) => entry.name === name || entry.aliases?.includes(name))
  return command ? { command, argument: (match[2] ?? '').trim() } : null
}

function matchesCommandQuery(command: ComposerCommandDef, query: string): boolean {
  const names = [command.name, ...(command.aliases ?? [])]
  return names.some((name) => name.toLowerCase().includes(query))
}

/** Commands matching the incomplete slash token at the start of a composer value. */
export function filterComposerCommandSuggestions(input: string): ComposerCommandDef[] {
  const secform = secformSuggestion(input)
  if (secform) return [secform]
  if (!input.startsWith('/') || /\s/.test(input)) return []
  const query = input.slice(1).toLowerCase()
  return COMPOSER_COMMANDS.filter((command) => matchesCommandQuery(command, query))
}

/**
 * When the composer value is a completed `/skills` command (optionally with a filter),
 * return the filter text. Returns null when the skills picker should stay closed.
 */
export function parseSkillsPickerQuery(input: string): string | null {
  const match = /^\/skills(?:\s(.*))?$/i.exec(input)
  if (!match) return null
  return match[1] ?? ''
}

export interface InlineSkillToken {
  index: number
  length: number
  skillId: string
}

/**
 * Find an inline `@skill` token referencing a known skill. The token can sit
 * anywhere in the text (embedded between the user's typing). Longest names
 * win and matches must sit on token boundaries. Returns the first match only.
 */
export function findInlineSkillToken<T extends { id: string; name: string }>(
  text: string,
  skills: T[]
): InlineSkillToken | null {
  const candidates: { key: string; skillId: string }[] = []
  for (const skill of skills) {
    if (skill.name) candidates.push({ key: skill.name, skillId: skill.id })
    if (skill.id && skill.id !== skill.name) candidates.push({ key: skill.id, skillId: skill.id })
  }
  candidates.sort((a, b) => b.key.length - a.key.length)
  for (const { key, skillId } of candidates) {
    let from = 0
    for (;;) {
      const index = text.indexOf(`@${key}`, from)
      if (index === -1) break
      const after = text[index + key.length + 1]
      const before = index === 0 ? ' ' : text[index - 1]
      const afterOk = after === undefined || /[\s,.;:!?()\]}]/.test(after)
      const beforeOk = /[\s(\[{'\"]/.test(before)
      if (afterOk && beforeOk) return { index, length: key.length + 1, skillId }
      from = index + 1
    }
  }
  return null
}

/** Remove the inline skill token (if any) from message text before sending. */
export function removeInlineSkillToken<T extends { id: string; name: string }>(
  text: string,
  skills: T[]
): string {
  const token = findInlineSkillToken(text, skills)
  if (!token) return text
  return text.slice(0, token.index) + text.slice(token.index + token.length)
}

export function filterSkillSuggestions<T extends { id: string; name: string; description: string }> (
  skills: T[],
  query: string
): T[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return skills
  return skills.filter((skill) => {
    return (
      skill.name.toLowerCase().includes(normalized) ||
      skill.id.toLowerCase().includes(normalized) ||
      skill.description.toLowerCase().includes(normalized)
    )
  })
}

// ---------------------------------------------------------------------------
// `@` mentions: files and folders (and bots where the composer offers them); skills are in `/`
// ---------------------------------------------------------------------------

/** Characters a mention query may contain; `(` and friends end it, so `@Injectable(` stops matching. */
const MENTION_PATH_CHAR = /[^\s()[\]{}<>"'`;:,@]/
/** What may sit before the `@`, the same set `findInlineSkillToken` accepts. */
const MENTION_BEFORE_OK = /[\s(\[{'"]/

export interface MentionQuery {
  /** Index of the `@` in the text. */
  index: number
  /** Text between the `@` and the caret. */
  query: string
}

/**
 * The `@query` the caret is at the end of, or null. The `@` must start the text or follow
 * whitespace or an opening bracket or quote, so `me@review` and `a@b.com` are ordinary text.
 * Nothing opens inside an unclosed ``` fence. Only the part before the caret is the query.
 */
export function findMentionQueryAtCaret(text: string, caret: number): MentionQuery | null {
  if (!Number.isInteger(caret) || caret < 0) return null
  const end = Math.min(caret, text.length)
  let start = end
  while (start > 0 && MENTION_PATH_CHAR.test(text[start - 1])) start--
  if (start === 0 || text[start - 1] !== '@') return null
  const index = start - 1
  const before = index === 0 ? ' ' : text[index - 1]
  if (!MENTION_BEFORE_OK.test(before)) return null
  const fences = text.slice(0, end).split('```').length - 1
  if (fences % 2 === 1) return null
  return { index, query: text.slice(index + 1, end) }
}

// ---------------------------------------------------------------------------
// `#` thread tags: the owner's threads, on every computer
// ---------------------------------------------------------------------------

/** Characters a `#` query may contain: a space or another `#` ends it, so `# Heading` and `## Title` never open it. */
const THREAD_TAG_CHAR = /[^\s#()[\]{}<>"'`;:,@]/
/** What `#` stands for when it is not a thread: an issue or PR number, or a colour. */
const THREAD_TAG_LITERAL = /^(?:\d+|(?=\S*\d)[0-9a-f]{3,4}|([0-9a-f])\1\1|[0-9a-f]{6}|[0-9a-f]{8})$/i

/**
 * The `#query` the caret is at the end of, or null: the thread tag being typed. The `#` must start the text or follow
 * whitespace or an opening bracket or quote, so `C#`, `page#top` and `file.ts#L42` are ordinary text. An issue number
 * (`#123`), a colour (`#fff`, `#1a2b3c`), a heading (`# Title`) and anything in code (an unclosed ``` fence, or inline
 * code on the same line) never open the list. Nor does a `/` command's text: its arguments may be secrets, and what the
 * list is given is searched on every computer.
 */
export function findThreadTagQueryAtCaret(text: string, caret: number): MentionQuery | null {
  if (!Number.isInteger(caret) || caret < 0) return null
  if (/^\s*\//.test(text)) return null
  const end = Math.min(caret, text.length)
  let start = end
  while (start > 0 && THREAD_TAG_CHAR.test(text[start - 1])) start--
  if (start === 0 || text[start - 1] !== '#') return null
  const index = start - 1
  const before = index === 0 ? ' ' : text[index - 1]
  if (!MENTION_BEFORE_OK.test(before)) return null
  const query = text.slice(index + 1, end)
  if (THREAD_TAG_LITERAL.test(query)) return null
  return endsInCode(text.slice(0, index)) ? null : { index, query }
}

/** Whether text put after `head` would be code: in an unclosed ``` fence, or in inline code on the same line. */
function endsInCode(head: string): boolean {
  if ((head.split('```').length - 1) % 2 === 1) return true
  const line = head.slice(head.lastIndexOf('\n') + 1)
  return (line.split('`').length - 1) % 2 === 1
}

// ---------------------------------------------------------------------------
// `:` for emoji
// ---------------------------------------------------------------------------

const EMOJI_QUERY_CHAR = /[a-z0-9_+-]/i
/** An emoji's name has a letter in it, so a port or a time (`:3000`, `:30`) is not one; these three are. */
const EMOJI_NAME = /[a-z]|^(?:\+1|-1|100)$/i
/** What may sit before the `:`: what may before an `@`, or an emoji, as one is often typed right after another. */
const EMOJI_BEFORE_OK = /(?:^|[\s([{'"\uFE0F]|\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator})$/u

/**
 * The `:name` the caret is at the end of, or null: the emoji being typed. `file.ts:name`, `https://`, `std::vector`,
 * `10:30` and anything in code are ordinary text.
 */
export function findEmojiQueryAtCaret(text: string, caret: number): MentionQuery | null {
  if (!Number.isInteger(caret) || caret < 0) return null
  const end = Math.min(caret, text.length)
  let start = end
  while (start > 0 && EMOJI_QUERY_CHAR.test(text[start - 1])) start--
  if (start === 0 || text[start - 1] !== ':') return null
  const index = start - 1
  const query = text.slice(start, end)
  const head = text.slice(0, index)
  if (!EMOJI_NAME.test(query) || !EMOJI_BEFORE_OK.test(head.slice(-2)) || endsInCode(head)) return null
  return { index, query }
}

// ---------------------------------------------------------------------------
// `/` for skills: at the start with the commands, mid-message skills only
// ---------------------------------------------------------------------------

/** Characters a `/` skill query may contain: no `/`, so a path never reads as one. */
const SLASH_QUERY_CHAR = /[^\s/()[\]{}<>"'`;,@]/

export interface SlashQuery {
  /** Index of the `/` in the text; 0 when it starts the message. */
  index: number
  /** Text between the `/` and the caret. */
  query: string
}

/**
 * The `/query` the caret is at the end of, or null. The `/` must start the text or follow
 * whitespace, so `src/re` and `and/or` are ordinary text; a `/` just after the caret
 * (`/usr|/bin`) means a path is being edited. Nothing opens inside an unclosed ``` fence.
 */
export function findSlashQueryAtCaret(text: string, caret: number): SlashQuery | null {
  if (!Number.isInteger(caret) || caret < 0) return null
  const end = Math.min(caret, text.length)
  if (text[end] === '/') return null
  let start = end
  while (start > 0 && SLASH_QUERY_CHAR.test(text[start - 1])) start--
  if (start === 0 || text[start - 1] !== '/') return null
  const index = start - 1
  if (index > 0 && !/\s/.test(text[index - 1])) return null
  const fences = text.slice(0, end).split('```').length - 1
  if (fences % 2 === 1) return null
  return { index, query: text.slice(index + 1, end) }
}

/**
 * Skills a `/query` offers: names and ids that contain it (descriptions are not searched, so
 * an ordinary `/word` mid-message rarely opens a list), an exact name first, then prefixes.
 */
export function filterSlashSkills<T extends { id: string; name: string }>(skills: T[], query: string, limit = 8): T[] {
  const normalized = query.trim().toLowerCase()
  const rank = (skill: T): number => {
    const names = [skill.name.toLowerCase(), skill.id.toLowerCase()]
    if (!normalized) return 2
    if (names.includes(normalized)) return 0
    if (names.some((name) => name.startsWith(normalized))) return 1
    if (names.some((name) => name.includes(normalized))) return 2
    return -1
  }
  return skills
    .map((skill, order) => ({ skill, order, rank: rank(skill) }))
    .filter((entry) => entry.rank >= 0)
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .slice(0, Math.max(0, limit))
    .map((entry) => entry.skill)
}

/** One row of the `/` list: a command (only at the start of the message) or a skill. */
export type SlashItem<S> = { kind: 'command'; command: ComposerCommandDef } | { kind: 'skill'; skill: S }

/**
 * What the `/` list shows for the box and caret. At the start of a one-word message it lists
 * matching commands, then matching skills; after whitespace mid-message it lists skills only.
 * `range` is the text a picked skill replaces; null when the list is closed. `skillsAtStart: false`
 * leaves the start of the message to the commands alone.
 */
export function slashSuggestions<S extends { id: string; name: string }>(
  text: string,
  caret: number,
  options: { commands: ComposerCommandDef[]; skills: S[]; skillsAtStart?: boolean }
): { items: SlashItem<S>[]; midMessage: boolean; range: { index: number; end: number } | null } {
  // `/secform` keeps its row while its fields are typed after it (`secformSuggestion`).
  const secform = options.commands.length === 1 && options.commands[0]!.name === SECFORM_COMMAND && /^\/secform\s/i.test(text)
  if (secform) return { items: [{ kind: 'command', command: options.commands[0]! }], midMessage: false, range: null }
  if (text.startsWith('/') && !/\s/.test(text)) {
    const query = text.slice(1)
    const items: SlashItem<S>[] = [
      ...options.commands.map((command): SlashItem<S> => ({ kind: 'command', command })),
      ...(options.skillsAtStart === false ? [] : filterSlashSkills(options.skills, query)).map(
        (skill): SlashItem<S> => ({ kind: 'skill', skill })
      )
    ]
    return { items, midMessage: false, range: items.length ? { index: 0, end: text.length } : null }
  }
  const slash = findSlashQueryAtCaret(text, caret)
  if (!slash || slash.index === 0) return { items: [], midMessage: false, range: null }
  const items = filterSlashSkills(options.skills, slash.query).map((skill): SlashItem<S> => ({ kind: 'skill', skill }))
  return { items, midMessage: true, range: items.length ? { index: slash.index, end: Math.min(caret, text.length) } : null }
}

export interface MentionSkill {
  id: string
  name: string
  description: string
}

/**
 * A skill as the composer offers it: this computer's (`SkillDescriptor`), or one another computer's composer lists for
 * a chat that runs there (`composer.options`), with where it comes from when that computer says.
 */
export type ComposerSkill = MentionSkill & Partial<Pick<SkillDescriptor, 'scope' | 'source' | 'managed'>>

/** A file or folder row of the `@` list. Skills are not offered there; they come from `/`. */
export type FileMentionItem = { kind: 'file' | 'directory'; path: string; positions: number[] }

/** The daemon's file and folder results as `@` rows, in the order it ranked them, at most `limit`. */
export function fileMentionSuggestions(
  files: Array<{ path: string; kind: 'file' | 'directory'; positions: number[] }>,
  options: { limit?: number } = {}
): FileMentionItem[] {
  const { limit = 20 } = options
  return files.slice(0, Math.max(0, limit)).map((file) => ({ kind: file.kind, path: file.path, positions: file.positions }))
}

/**
 * The one text edit both pick paths use: replace `range` with `replacement` and report the
 * caret after it. A space left doubled by the edit is collapsed, so removing `@src` from
 * `look at @src now` gives `look at now`.
 */
export function applyMentionPick(
  text: string,
  range: { index: number; end: number },
  replacement: string
): { value: string; caret: number } {
  const before = text.slice(0, range.index)
  let after = text.slice(range.end)
  const spaceBefore = replacement === '' ? before === '' || /\s$/.test(before) : /\s$/.test(replacement)
  if (spaceBefore && after.startsWith(' ')) after = after.slice(1)
  return { value: before + replacement + after, caret: before.length + replacement.length }
}

/** A mention search result belongs to the picker only while its thread/project scope and query still match. */
export function isMentionResultCurrent(
  result: { scopeKey: string; query: string },
  current: { scopeKey: string; query: string }
): boolean {
  return result.scopeKey === current.scopeKey && result.query === current.query
}

/** Absolute path of a root-relative search result, joined the way the Files tree builds drag paths. */
export function joinMentionPath(root: string, relative: string): string {
  return `${root.replace(/[\\/]$/, '')}/${relative.replace(/^[\\/]/, '')}`
}

/** The reference a picked file or folder adds: a folder result becomes a `folder` reference. */
export function mentionItemReference(
  item: FileMentionItem,
  root: string,
  scope: { threadId?: string; projectId?: string },
  id: string
): ChatReference {
  const trimmed = item.path.replace(/\/+$/, '')
  const title = trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed
  return {
    id,
    kind: item.kind === 'directory' ? 'folder' : 'file',
    title,
    path: joinMentionPath(root, trimmed),
    threadId: scope.threadId,
    projectId: scope.projectId
  }
}

export type PickerNavigationKey = 'ArrowDown' | 'ArrowUp' | 'ArrowRight' | 'ArrowLeft' | 'PageDown' | 'PageUp' | 'Home' | 'End'

const PICKER_PAGE = 8

/** The next selected row for a picker key; arrows wrap, pages and Home/End clamp. */
export function moveSelection(current: number, key: string, count: number): number {
  if (count <= 0) return 0
  const last = count - 1
  switch (key) {
    case 'ArrowDown':
    case 'ArrowRight': return (current + 1) % count
    case 'ArrowUp':
    case 'ArrowLeft': return (current - 1 + count) % count
    case 'PageDown': return Math.min(last, current + PICKER_PAGE)
    case 'PageUp': return Math.max(0, current - PICKER_PAGE)
    case 'Home': return 0
    case 'End': return last
    default: return Math.min(Math.max(current, 0), last)
  }
}

/** A key that belongs to an input method editor (composing text), including the Safari commit key. */
export function isImeComposing(event: { isComposing?: boolean; keyCode?: number }): boolean {
  return event.isComposing === true || event.keyCode === 229
}

export type PickerKeyAction =
  | { type: 'move'; key: PickerNavigationKey }
  | { type: 'pick' }
  | { type: 'dismiss' }
  /** Handled with nothing to do (the key is not passed to the text box). */
  | { type: 'swallow' }

const NAVIGATION_KEYS = new Set<string>(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'])
/** In a picker drawn as one row; the other keys still move the caret. */
const ROW_NAVIGATION_KEYS = new Set<string>(['ArrowRight', 'ArrowLeft'])

/**
 * What an open picker does with a key, or null to let the text box have it. Nothing happens
 * while an input method is composing, so Enter that commits text never picks or sends.
 * With no rows, `swallowWhenEmpty` keeps Enter and the arrows from reaching the text box.
 */
export function pickerKeyAction(
  event: {
    key: string
    shiftKey?: boolean
    ctrlKey?: boolean
    metaKey?: boolean
    altKey?: boolean
    isComposing?: boolean
    keyCode?: number
  },
  options: { count: number; swallowWhenEmpty?: boolean; row?: boolean }
): PickerKeyAction | null {
  if (isImeComposing(event)) return null
  const modified = Boolean(event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
  if (event.key === 'Escape') return modified ? null : { type: 'dismiss' }
  const isNavigation = (options.row ? ROW_NAVIGATION_KEYS : NAVIGATION_KEYS).has(event.key)
  const isEnter = event.key === 'Enter' && !event.shiftKey
  const isTab = event.key === 'Tab' && !modified
  if (!isNavigation && !isEnter && !isTab) return null
  if (isNavigation && modified) return null
  if (options.count <= 0) {
    return options.swallowWhenEmpty && (isNavigation || isEnter) ? { type: 'swallow' } : null
  }
  if (isNavigation) return { type: 'move', key: event.key as PickerNavigationKey }
  return { type: 'pick' }
}
