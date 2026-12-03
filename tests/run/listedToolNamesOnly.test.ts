/**
 * What a turn is told names only tools it is listed (docs/plans/bot-turn-capabilities.md, rule 1): no text a model
 * reads names an old tool name (`OLD_TOOL_NAMES`), which no turn is ever listed. Calls under an old name still work
 * (rule 7); only the words a model reads change.
 *
 * Refusals, notices and descriptions are written all over the main side, many only reached by one failing call, so this
 * reads the source: every string literal in src/mms and src/shared with a space in it (prose, not a tool's name alone),
 * template literals included. Comments are not read. `toolAuthorityParity.test.ts` checks what each kind of turn is
 * listed and told at run time, including text built from parts.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { BOT_TURN_KINDS, turnRefusals } from '../../src/mms/bots/activation/turnKinds'
import { oldToolNamesIn } from './oldToolNames'

const ROOT = join(__dirname, '..', '..')
const SCANNED = ['src/mms', 'src/shared']

/**
 * Where an old name may stay, and why. A file listed here that no longer says any of its names fails too, so the list
 * never outlives what it excuses.
 */
const ALLOWED: ReadonlyArray<{ file: string; names: readonly string[] | 'any'; why: string }> = [
  { file: 'src/mms/bots/changelog.ts', names: 'any', why: 'tells a bot what an old name became ("it was work_start"); entries past the newest 12 are never shown' },
  { file: 'src/mms/run/db/migrations.ts', names: ['ask_user'], why: 'a SQL comment in a migration, which no model reads' },
  { file: 'src/mms/run/mcp/appTools/delegation.ts', names: ['continue_subagent', 'delegate_task', 'create_subagent'], why: 'the descriptions of the old delegation tools themselves, which are never listed' }
]

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.tsx?$/.test(name) && !name.endsWith('.d.ts') ? [path] : []
  })
}

/** Each prose string literal of `file` that names an old tool: where it is, and the names. */
function oldNamesInSource(file: string): Array<{ line: number; names: string[]; text: string }> {
  const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true)
  const found: Array<{ line: number; names: string[]; text: string }> = []
  const visit = (node: ts.Node): void => {
    let text: string | undefined
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text
    else if (ts.isTemplateExpression(node)) text = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join('${…}')
    // A tool's name alone (`name: 'bot_send'`, a map key) is code; text with a space in it is words someone reads.
    if (text !== undefined && /\s/.test(text)) {
      const names = oldToolNamesIn(text)
      if (names.length) found.push({ line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1, names, text: text.slice(0, 160) })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

describe('text a model reads names only listed tools', () => {
  it('no prose in the main side or the shared code names an old tool, outside the files that must', () => {
    const allowedHits = new Map<string, number>()
    const wrong: string[] = []
    for (const file of SCANNED.flatMap((dir) => sourceFiles(join(ROOT, dir)))) {
      const path = relative(ROOT, file).split(sep).join('/')
      const allowed = ALLOWED.find((entry) => entry.file === path)
      for (const hit of oldNamesInSource(file)) {
        const excused = allowed && (allowed.names === 'any' || hit.names.every((name) => (allowed.names as readonly string[]).includes(name)))
        if (excused) allowedHits.set(path, (allowedHits.get(path) ?? 0) + 1)
        else wrong.push(`${path}:${hit.line} names ${hit.names.join(', ')}: ${hit.text}`)
      }
    }
    expect(wrong, 'Name the tool as it is listed (thread_send with thread "bot:<name>", request_answer, thread_create with kind "subagent", …); `listedFormOf` gives it').toEqual([])
    for (const entry of ALLOWED) expect(allowedHits.get(entry.file) ?? 0, `${entry.file} no longer names an old tool: remove it from ALLOWED`).toBeGreaterThan(0)
  })

  it('no kind of turn is refused a tool by its old name', () => {
    const held = new Set(['watch_start', 'remind', 'question_answer', 'question_ask', 'question_withdraw', 'bot_send', 'work_start', 'work_wait', 'subagent_start', 'automation_enable'])
    for (const [kind, rights] of Object.entries(BOT_TURN_KINDS))
      for (const [tool, text] of turnRefusals(rights, held)) expect(oldToolNamesIn(text), `${kind}: ${tool}`).toEqual([])
  })

  it('the check finds an old name in a refusal, a template and a description, and passes a name alone', () => {
    // A control: what the scan above would miss if it read nothing.
    expect(oldToolNamesIn('bot_send needs a message.')).toEqual(['bot_send'])
    expect(oldToolNamesIn('Message it with thread_send to bot:<name> (it was bot_send), or work_start.')).toEqual(['bot_send', 'work_start'])
    expect(oldToolNamesIn('Use thread_send, request_answer and thread_create; bot_sender is no tool.')).toEqual([])
  })
})
