import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { GIT_ACCESS, gitAccessOf, USER_REQUEST_LABELS } from '../src/mms/protocol/gitAccess'
import { PROTOCOL_METHODS } from '../src/mms/protocol/types'

/** Each `case '<method>':` block of the protocol handlers, with the labels that share it. */
function handlerBlocks(): Map<string, string> {
  const lines = readFileSync(join(__dirname, '..', 'src', 'mms', 'protocol', 'handlers.ts'), 'utf8').split('\n')
  const label = /^(\s*)case '([^']+)':/
  const blocks = new Map<string, string>()
  for (let index = 0; index < lines.length; index++) {
    const first = label.exec(lines[index]!)
    if (!first) continue
    const labels = [first[2]!]
    let next = index + 1
    while (next < lines.length && label.test(lines[next]!)) labels.push(label.exec(lines[next++]!)![2]!)
    const indent = first[1]!
    let end = next
    while (end < lines.length && !lines[end]!.startsWith(`${indent}case '`) && !lines[end]!.startsWith(`${indent}default:`) && !lines[end]!.startsWith(`${indent.slice(2)}}`)) end++
    const body = lines.slice(index, end).join('\n')
    for (const name of labels) if (!blocks.has(name)) blocks.set(name, body)
    index = next - 1
  }
  return blocks
}

// ---------------------------------------------------------------------------------------------------------
// Following calls through services

const ROOT = join(__dirname, '..', 'src', 'mms')

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? sources(path) : /\.ts$/.test(name) && !name.endsWith('.d.ts') ? [path] : []
  })
}

/** The callee a call expression names: `Class.method` where the class can be told, else the bare name. */
function calleeOf(call: ts.CallExpression, className: string | undefined, locals: Map<string, string>): string | null {
  const target = call.expression
  if (ts.isIdentifier(target)) return target.text
  if (!ts.isPropertyAccessExpression(target)) return null
  const name = target.name.text
  const owner = target.expression
  if (owner.kind === ts.SyntaxKind.ThisKeyword) return className ? `${className}.${name}` : name
  if (ts.isNewExpression(owner) && ts.isIdentifier(owner.expression)) return `${owner.expression.text}.${name}`
  if (ts.isParenthesizedExpression(owner) && ts.isNewExpression(owner.expression) && ts.isIdentifier(owner.expression.expression)) return `${owner.expression.expression.text}.${name}`
  if (ts.isIdentifier(owner) && locals.has(owner.text)) return `${locals.get(owner.text)}.${name}`
  const text = owner.getText()
  if (/\bgitService$/.test(text)) return `GitService.${name}`
  if (/\bcodeHost$/.test(text)) return `CodeHost.${name}`
  if (/\bgithub$/.test(text)) return `GitHubService.${name}`
  return name
}

/** What each handler block calls, as `Class.method` or a bare function name. */
function handlerCalls(): Map<string, Set<string>> {
  const path = join(ROOT, 'protocol', 'handlers.ts')
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true)
  const result = new Map<string, Set<string>>()
  const visit = (node: ts.Node): void => {
    if (ts.isCaseBlock(node)) {
      let labels: string[] = []
      for (const clause of node.clauses) {
        if (ts.isCaseClause(clause) && ts.isStringLiteralLike(clause.expression)) labels.push(clause.expression.text)
        if (!clause.statements.length) continue
        const out = new Set<string>()
        const locals = new Map<string, string>()
        const walk = (child: ts.Node): void => {
          if (ts.isVariableDeclaration(child) && ts.isIdentifier(child.name) && child.initializer && ts.isNewExpression(child.initializer) && ts.isIdentifier(child.initializer.expression)) locals.set(child.name.text, child.initializer.expression.text)
          if (ts.isCallExpression(child)) {
            const callee = calleeOf(child, undefined, locals)
            if (callee) out.add(callee)
          }
          ts.forEachChild(child, walk)
        }
        for (const statement of clause.statements) walk(statement)
        for (const label of labels) if (!result.has(label)) result.set(label, out)
        labels = []
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return result
}

/**
 * Services and functions that change the user's own checkout or remote rather than Mousse's: their handler
 * must declare `userRequested` and carry the user's request.
 */
const USER_CHANGES = /^(PublishService\.(publish|recoverPending)|CodeRevertService\.\w+|ManagedConflictService\.abort|discardPendingChanges|PullRequestThreadService\.startThread|startThread)$/

const MUTATIONS = /gitService\.(stage|stageAll|unstage|unstageAll|discard|fetch|pull|abortInProgress|init|createBranch|renameBranch|deleteBranch|checkout|commit|push)\(|codeHost\.(createPullRequest|mergePullRequest|closePullRequest)\(|github\.(createRepository|cloneRepository)\(|gitUserAction\(/
const READS = /gitService\.(getStatus|getDiff|getLog|getBranches|getDiffStats|lastCommitMessage|readBranchSummary|describeCommitInput|isRepo)\(|codeHost\.\w+\(/

/** Declared `userRequested` without a GitService or code host change in their own block, and why. */
const USER_REQUESTED_ELSEWHERE: Record<string, string> = {
  'operations.abort': 'aborts a merge, rebase or publish the user started, through the operation service',
  'operations.recover': 'finishes or cancels a user operation after a restart, on the user\'s request',
  'publish.start': 'Publish writes the user\'s branch, through the publish service'
}

describe('GIT_ACCESS', () => {
  const blocks = handlerBlocks()

  it('declares every protocol method, and only those', () => {
    const methods = [...new Set(PROTOCOL_METHODS)]
    expect(Object.keys(GIT_ACCESS).sort()).toEqual([...methods].sort())
    for (const method of methods) expect(['none', 'read', 'owned', 'userRequested']).toContain(gitAccessOf(method))
    expect(gitAccessOf('not.a.method')).toBeUndefined()
  })

  it('declares userRequested for every method whose handler changes the user\'s repository or GitHub', () => {
    const wrong = [...new Set(PROTOCOL_METHODS)].filter((method) => MUTATIONS.test(blocks.get(method) ?? '') && GIT_ACCESS[method] !== 'userRequested')
    expect(wrong).toEqual([])
  })

  it('declares a Git read at least for every method whose handler reads Git', () => {
    const wrong = [...new Set(PROTOCOL_METHODS)].filter((method) => READS.test(blocks.get(method) ?? '') && GIT_ACCESS[method] === 'none')
    expect(wrong).toEqual([])
  })

  it('a handler that changes the user\'s checkout through a service declares userRequested and carries the request', () => {
    const handlers = handlerCalls()
    const blocks = handlerBlocks()
    const wrong = [...new Set(PROTOCOL_METHODS)]
      .filter((method) => [...(handlers.get(method) ?? [])].some((callee) => USER_CHANGES.test(callee)))
      .filter((method) => GIT_ACCESS[method] !== 'userRequested' || !(method in USER_REQUEST_LABELS || /gitUserAction\(/.test(blocks.get(method) ?? '')))
    expect(wrong).toEqual([])
  })

  it('declares userRequested only where a handler passes the user\'s request, or says why not', () => {
    const unexplained = [...new Set(PROTOCOL_METHODS)].filter((method) => GIT_ACCESS[method] === 'userRequested' && !MUTATIONS.test(blocks.get(method) ?? '') && !(method in USER_REQUEST_LABELS) && !(method in USER_REQUESTED_ELSEWHERE))
    expect(unexplained).toEqual([])
  })
})
