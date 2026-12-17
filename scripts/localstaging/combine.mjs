// Combines open pull requests onto master without a checkout: `git merge-tree --write-tree` folds each PR head onto
// the result so far, in a set order, and `git commit-tree` records it. Nothing is merged on GitHub and no working
// tree changes. CHANGELOG.md is joined line by line (union); every other clash leaves the PR out, with the reason.
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

// The combined commits exist only in the local mirror; they never leave this computer.
const IDENTITY = { GIT_AUTHOR_NAME: 'Mousse localstaging', GIT_AUTHOR_EMAIL: 'localstaging@mousse.invalid', GIT_COMMITTER_NAME: 'Mousse localstaging', GIT_COMMITTER_EMAIL: 'localstaging@mousse.invalid' }
const NOTHING_TO_TRY = /^(tests?|docs|scripts|\.github|moostack)\/|^[^/]+\.md$|^CHANGELOG\.md$/

export function git(repo, args, options = {}) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...options }).trim()
}

function tryGit(repo, args, options = {}) {
  try {
    return { ok: true, out: git(repo, args, options) }
  } catch (error) {
    return { ok: false, out: `${error.stdout ?? ''}`.trim(), err: `${error.stderr ?? ''}`.trim() }
  }
}

const ghJson = (args) => JSON.parse(execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }))

/** The longest summary kept; a longer first sentence is cut at a word and ends with "…". */
export const SUMMARY_CHARS = 140

/** Markdown shown as one plain line: comments, images, links, code marks and bold marks go. Pure. */
function plainText(markdown) {
  return markdown
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/`+|\*\*|__/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * One line that says what a PR is about, for the localstaging checklist: the first sentence of its "## Problem"
 * section, else of "## Change", at most {@link SUMMARY_CHARS} characters. The title when the body has neither. Pure.
 */
export function pullRequestSummary(body, title) {
  const text = typeof body === 'string' ? body.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?(-->|$)/g, '') : ''
  for (const heading of ['problem', 'change']) {
    const match = new RegExp(`^#{2,3}[ \\t]*${heading}s?[ \\t]*$`, 'im').exec(text)
    if (!match) continue
    const rest = text.slice(match.index + match[0].length)
    const end = rest.search(/^#{1,6}[ \t]/m)
    // The first paragraph's first sentence; a list's first item counts as a paragraph once its marker is gone.
    const paragraph = (end < 0 ? rest : rest.slice(0, end)).trim().split(/\n[ \t]*\n/)[0] ?? ''
    const line = plainText(paragraph.replace(/^([-*+]|\d+[.)])[ \t]+/, ''))
    if (!line) continue
    const sentence = (line.match(/^.+?[.!?:](?=\s|$)/)?.[0] ?? line).replace(/:$/, '.')
    if (sentence.length <= SUMMARY_CHARS) return sentence
    const cut = sentence.slice(0, SUMMARY_CHARS - 1)
    const space = cut.lastIndexOf(' ')
    return `${(space > SUMMARY_CHARS / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`
  }
  return title
}

/** A PR as the manifest lists it among the PRs in a version, with its one-line summary. Pure. */
export function manifestPullRequest(pr) {
  return { number: pr.number, title: pr.title, summary: pr.summary || pr.title, url: pr.url, head: pr.head, files: pr.files, nothingToTry: nothingToTry(pr.files) }
}

/** The PRs to combine: every open PR with `label`, or the ones named. Drafts are skipped unless named. */
export function listPullRequests({ repo, label = 'ready', named = [], run = ghJson }) {
  const fields = 'number,title,body,headRefOid,headRefName,baseRefName,isDraft,url,files'
  const prs = named.length
    ? named.map((n) => run(['pr', 'view', String(n), '--repo', repo, '--json', `${fields},state`])).filter((pr) => pr.state === 'OPEN')
    : run(['pr', 'list', '--repo', repo, '--label', label, '--state', 'open', '--limit', '200', '--json', fields]).filter((pr) => !pr.isDraft)
  return prs.map((pr) => ({
    number: pr.number,
    title: pr.title,
    summary: pullRequestSummary(pr.body, pr.title),
    head: pr.headRefOid,
    headRef: pr.headRefName,
    baseRef: pr.baseRefName,
    url: pr.url,
    files: (pr.files ?? []).map((file) => file.path),
    named: named.includes(pr.number)
  }))
}

/** Fetches master and each PR head into the local mirror, in one fetch. */
export function fetchHeads(mirror, prs, { remote = 'origin', base = 'master' } = {}) {
  const specs = [`+refs/heads/${base}:refs/heads/${base}`, ...prs.map((pr) => `+refs/pull/${pr.number}/head:refs/localstaging/pr/${pr.number}`)]
  git(mirror, ['fetch', '--no-tags', '--quiet', remote, ...specs])
}

/** Whether a PR only changes files no one can try in the app (tests, docs, scripts, workflows). */
export function nothingToTry(files) {
  return files.length > 0 && files.every((path) => NOTHING_TO_TRY.test(path))
}

/**
 * The order PRs are folded in: named PRs first; a PR based on another PR's branch right after that PR; then PRs
 * sharing the fewest files with the others (so one big overlapping PR is left out rather than several small ones);
 * then the oldest. Pure.
 */
export function orderPullRequests(prs) {
  const shared = new Map(prs.map((pr) => [pr.number, 0]))
  const owners = new Map()
  for (const pr of prs) for (const file of pr.files) owners.set(file, (owners.get(file) ?? 0) + 1)
  for (const pr of prs) shared.set(pr.number, pr.files.filter((file) => (owners.get(file) ?? 0) > 1).length)
  const sorted = [...prs].sort((a, b) =>
    Number(b.named) - Number(a.named) || shared.get(a.number) - shared.get(b.number) || a.number - b.number)
  const byHeadRef = new Map(prs.map((pr) => [pr.headRef, pr]))
  const placed = new Set()
  const order = []
  const place = (pr, seen = new Set()) => {
    if (placed.has(pr.number) || seen.has(pr.number)) return
    seen.add(pr.number)
    const base = byHeadRef.get(pr.baseRef)
    if (base) place(base, seen)
    placed.add(pr.number)
    order.push(pr)
  }
  for (const pr of sorted) place(pr)
  return order
}

function conflictedFiles(output) {
  // `merge-tree --write-tree --name-only`: the tree id, then the conflicted paths, then a blank line and messages.
  const lines = output.split('\n')
  const files = []
  for (const line of lines.slice(1)) {
    if (!line.trim()) break
    files.push(line.trim())
  }
  return [...new Set(files)]
}

/**
 * Folds `order` onto `base` in the mirror. Returns the combined commit, the PRs in, and the PRs left out with the
 * reason: a clash with master itself, or with a PR already in (named), in which files.
 */
export function foldPullRequests({ mirror, base, order, attributes }) {
  const withUnion = ['-c', `core.attributesFile=${attributes}`]
  let current = git(mirror, ['rev-parse', base])
  const baseSha = current
  const included = []
  const leftOut = []
  for (const pr of order) {
    const head = `refs/localstaging/pr/${pr.number}`
    const merged = tryGit(mirror, [...withUnion, 'merge-tree', '--write-tree', '--name-only', current, head])
    if (merged.ok) {
      const tree = merged.out.split('\n')[0]
      current = git(mirror, ['commit-tree', tree, '-p', current, '-p', head, '-m', `localstaging: #${pr.number} ${pr.title}`], { env: { ...process.env, ...IDENTITY } })
      included.push(pr)
      continue
    }
    const files = conflictedFiles(merged.out)
    const alone = tryGit(mirror, [...withUnion, 'merge-tree', '--write-tree', '--name-only', baseSha, head])
    if (!alone.ok) {
      leftOut.push({ ...pr, reason: 'clash-master', files: conflictedFiles(alone.out) })
    } else {
      const other = included.find((inPr) => inPr.files.some((file) => files.includes(file)))
      leftOut.push({ ...pr, reason: 'clash-pr', with: other?.number, files })
    }
  }
  return { base: baseSha, commit: current, tree: git(mirror, ['rev-parse', `${current}^{tree}`]), included, leftOut }
}

/** Writes the union rule for CHANGELOG.md, the only file joined automatically. */
export function writeUnionAttributes(dir) {
  const path = join(dir, 'localstaging.gitattributes')
  writeFileSync(path, 'CHANGELOG.md merge=union\n')
  return path
}

/** One line per left-out PR, in plain words. Pure. */
export function leftOutLine(pr) {
  const files = pr.files?.length ? ` in ${pr.files.slice(0, 3).join(', ')}${pr.files.length > 3 ? ` and ${pr.files.length - 3} more` : ''}` : ''
  switch (pr.reason) {
    case 'clash-master': return `#${pr.number} clashes with master${files}`
    case 'clash-pr': return `#${pr.number} clashes with #${pr.with ?? '?'}${files}`
    case 'typecheck': return `#${pr.number} merges, but the typecheck fails with it on today's master (${pr.errors} error${pr.errors === 1 ? '' : 's'}${files})`
    case 'typecheck-together': return `#${pr.number} breaks the typecheck together with ${pr.with.map((n) => `#${n}`).join(', ')}${files}`
    default: return `#${pr.number} left out (${pr.reason})`
  }
}

/** The short report Loki relays. Pure. */
export function combineReport({ base, included, leftOut }) {
  const tryable = included.filter((pr) => !nothingToTry(pr.files))
  const quiet = included.filter((pr) => nothingToTry(pr.files))
  const lines = [`${included.length} PR${included.length === 1 ? '' : 's'} in on master ${base.slice(0, 7)}: ${tryable.map((pr) => `#${pr.number}`).join(' ') || 'none to try'}${quiet.length ? ` (and ${quiet.map((pr) => `#${pr.number}`).join(' ')}, nothing to try in the app)` : ''}.`]
  if (leftOut.length) {
    lines.push(`${leftOut.length} left out:`)
    for (const pr of leftOut) lines.push(`- ${leftOutLine(pr)}`)
  }
  return lines.join('\n')
}
