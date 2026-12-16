import { agentWorkflowPhaseName } from '../../../../shared/agentWorkflow'

/**
 * What Claude Code's `Workflow` call says about its run: the script's `meta` literal (its name, description and phases)
 * from the call's arguments, and from its result where the run writes (`transcriptDir`), its run id and its task id.
 * Both are read loosely: a field that is missing or shaped otherwise is left out, never guessed.
 */

export interface ClaudeWorkflowMeta {
  name?: string
  description?: string
  phases?: string[]
}

export interface ClaudeWorkflowLaunch {
  runId?: string
  taskId?: string
  dir?: string
  name?: string
  description?: string
}

const NAME_CHARS = 120
const DESCRIPTION_CHARS = 300
const MOST_PHASES = 24

function oneLine(value: string | undefined, max: number): string | undefined {
  const line = value?.replace(/\s+/g, ' ').trim()
  return line ? (line.length > max ? `${line.slice(0, max - 1)}…` : line) : undefined
}

/** The text from `open` (an opening bracket) to its closing bracket, skipping brackets inside strings and comments. */
function bracketed(source: string, open: number): string | undefined {
  const pairs: Record<string, string> = { '{': '}', '[': ']' }
  const close = pairs[source[open] ?? '']
  if (!close) return undefined
  let depth = 0
  for (let index = open; index < source.length; index += 1) {
    const char = source[index]!
    if (char === '"' || char === "'" || char === '`') {
      for (index += 1; index < source.length && source[index] !== char; index += 1) if (source[index] === '\\') index += 1
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index)
      index = end === -1 ? source.length : end
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      index = end === -1 ? source.length : end + 1
      continue
    }
    if (char === source[open]) depth += 1
    else if (char === close) {
      depth -= 1
      if (depth === 0) return source.slice(open, index + 1)
    }
  }
  return undefined
}

/** The text with its comments blanked out (strings kept as they are): `// name: 'old'` names nothing. */
function withoutComments(source: string): string {
  let out = ''
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!
    if (char === '"' || char === "'" || char === '`') {
      const start = index
      for (index += 1; index < source.length && source[index] !== char; index += 1) if (source[index] === '\\') index += 1
      out += source.slice(start, index + 1)
      continue
    }
    if (char === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index)
      out += ' '
      index = end === -1 ? source.length : end - 1
      continue
    }
    if (char === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      out += ' '
      index = end === -1 ? source.length : end + 1
      continue
    }
    out += char
  }
  return out
}

/** The value of `key: '<string>'` at the top level of an object literal's text, unescaped loosely. */
function stringField(objectText: string, key: string): string | undefined {
  // Only the object's own keys: nested objects are blanked out first.
  let flat = ''
  let depth = 0
  for (let index = 0; index < objectText.length; index += 1) {
    const char = objectText[index]!
    if (char === '"' || char === "'" || char === '`') {
      const start = index
      for (index += 1; index < objectText.length && objectText[index] !== char; index += 1) if (objectText[index] === '\\') index += 1
      flat += depth <= 1 ? objectText.slice(start, index + 1) : ' '
      continue
    }
    if (char === '{' || char === '[') depth += 1
    if (char === '}' || char === ']') depth -= 1
    flat += depth <= 1 || char === '}' || char === ']' ? char : ' '
  }
  const match = flat.match(new RegExp(`(?:^|[\\s,{])${key}\\s*:\\s*(['"\`])((?:\\\\.|(?!\\1)[\\s\\S])*)\\1`))
  return match ? match[2]!.replace(/\\(.)/g, '$1') : undefined
}

/** The script's `export const meta = { name, description, phases: [{ title }] }`, when it is a literal. */
export function claudeWorkflowMeta(script: unknown): ClaudeWorkflowMeta {
  if (typeof script !== 'string') return {}
  const at = script.search(/\bmeta\s*=\s*\{/)
  if (at === -1) return {}
  const found = bracketed(script, script.indexOf('{', at))
  if (!found) return {}
  const meta = withoutComments(found)
  const name = oneLine(stringField(meta, 'name'), NAME_CHARS)
  const description = oneLine(stringField(meta, 'description'), DESCRIPTION_CHARS)
  const phasesAt = meta.search(/\bphases\s*:\s*\[/)
  const list = phasesAt === -1 ? undefined : bracketed(meta, meta.indexOf('[', phasesAt))
  const phases: string[] = []
  if (list) {
    for (let index = 1; index < list.length && phases.length < MOST_PHASES; index += 1) {
      if (list[index] !== '{') continue
      const entry = bracketed(list, index)
      if (!entry) break
      const title = agentWorkflowPhaseName(stringField(entry, 'title'))
      if (title && !phases.includes(title)) phases.push(title)
      index += entry.length - 1
    }
  }
  return { ...(name ? { name } : {}), ...(description ? { description } : {}), ...(phases.length ? { phases } : {}) }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

/** A `Label: value` line of the result text. */
function textLine(text: string | undefined, label: string): string | undefined {
  const match = text?.match(new RegExp(`^${label}:[ \\t]*(.+)$`, 'm'))
  return match ? match[1]!.trim() : undefined
}

/**
 * Where a launched run writes and how the runtime names it: the result object's fields (`runId`, `taskId`,
 * `transcriptDir`, `workflowName`, `summary`), else the result text's lines ("Run ID: …", "Transcript dir: …").
 */
export function claudeWorkflowLaunch(toolUseResult: unknown, resultText: string | undefined): ClaudeWorkflowLaunch {
  const result = toolUseResult && typeof toolUseResult === 'object' && !Array.isArray(toolUseResult) ? (toolUseResult as Record<string, unknown>) : {}
  const runId = str(result.runId) ?? textLine(resultText, 'Run ID')
  const taskId = str(result.taskId) ?? resultText?.match(/\bTask ID:[ \t]*([A-Za-z0-9_-]+)/)?.[1]
  const dir = str(result.transcriptDir) ?? textLine(resultText, 'Transcript dir')
  const name = oneLine(str(result.workflowName), NAME_CHARS)
  const description = oneLine(str(result.summary) ?? textLine(resultText, 'Summary'), DESCRIPTION_CHARS)
  return {
    ...(runId && /^[A-Za-z0-9_-]{1,100}$/.test(runId) ? { runId } : {}),
    ...(taskId && /^[A-Za-z0-9_-]{1,100}$/.test(taskId) ? { taskId } : {}),
    ...(dir ? { dir } : {}),
    ...(name ? { name } : {}),
    ...(description ? { description } : {})
  }
}
