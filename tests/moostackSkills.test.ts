import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { splitSkillMarkdown } from '../src/mms/integrations/skills/yamlFrontmatter'
import { skillFrontmatterDiagnostics } from '../src/mms/integrations/skills/skillValidation'
import {
  assertContainedTarget,
  checkSkills,
  cleanSkills,
  findShadowingGlobalSkills,
  listSourceSkills,
  MARKER_FILE,
  resolveTargets,
  syncSkills
} from '../scripts/install-skills.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..')
const SKILLS_ROOT = join(REPO_ROOT, 'moostack', 'skills')

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('moostack skills metadata and routing', () => {
  it('every skill has valid frontmatter, matching folder name, and routing entries in AGENTS.md and moostack/README.md', () => {
    const agentsMd = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8')
    const readmeMd = readFileSync(join(REPO_ROOT, 'moostack', 'README.md'), 'utf8')
    const dirs = readdirSync(SKILLS_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()

    expect(dirs.length).toBeGreaterThan(0)
    for (const dir of dirs) {
      const skillPath = join(SKILLS_ROOT, dir, 'SKILL.md')
      expect(existsSync(skillPath), `missing SKILL.md for ${dir}`).toBe(true)
      const parsed = splitSkillMarkdown(readFileSync(skillPath, 'utf8'))
      expect(parsed.error, `${dir}: ${parsed.error}`).toBeUndefined()
      expect(skillFrontmatterDiagnostics(parsed.attributes, skillPath)).toEqual([])
      expect(parsed.attributes.name).toBe(dir)
      // Keep descriptions compact so harnesses that truncate progressive-disclosure catalogs still show the trigger.
      expect(String(parsed.attributes.description).length).toBeLessThanOrEqual(320)
      expect(agentsMd, `AGENTS.md missing route for ${dir}`).toContain(`moostack/skills/${dir}/SKILL.md`)
      expect(readmeMd, `moostack/README.md missing entry for ${dir}`).toContain(`\`${dir}\``)
    }
  })

  it('CLAUDE.md imports AGENTS.md so Claude Code loads the routing rules', () => {
    const claudeMd = readFileSync(join(REPO_ROOT, 'CLAUDE.md'), 'utf8').trim()
    expect(claudeMd).toContain('@AGENTS.md')
  })
})

describe('scripts/install-skills.mjs', () => {
  function writeSkill(root: string, name: string, body = 'body'): void {
    const dir = join(root, name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Use for ${name}.\n---\n\n${body}\n`, 'utf8')
  }

  it('syncs, verifies, updates stale copies, prunes removed managed skills, and preserves unmanaged skills', () => {
    const sourceRoot = makeTempDir('moostack-src-')
    const targetRoot = makeTempDir('moostack-dst-')
    const targets = [{ name: 'claude', dir: join(targetRoot, '.claude', 'skills') }]

    writeSkill(sourceRoot, 'work', 'v1')
    writeSkill(sourceRoot, 'debug', 'v1')

    // Pre-existing user skill must survive sync, prune, and clean.
    const userSkillDir = join(targets[0].dir, 'my-custom-skill')
    mkdirSync(userSkillDir, { recursive: true })
    writeFileSync(join(userSkillDir, 'SKILL.md'), 'custom', 'utf8')

    expect(checkSkills({ sourceRoot, targets }).ok).toBe(false)

    const first = syncSkills({ sourceRoot, targets })
    expect(first).toEqual({ installed: 2, updated: 0, unchanged: 0, pruned: 0, conflicts: [] })
    expect(checkSkills({ sourceRoot, targets })).toEqual({ ok: true, issues: [] })
    expect(existsSync(join(targets[0].dir, 'work', MARKER_FILE))).toBe(true)

    const repeat = syncSkills({ sourceRoot, targets })
    expect(repeat).toEqual({ installed: 0, updated: 0, unchanged: 2, pruned: 0, conflicts: [] })

    // Updating a source skill marks the target stale until re-synced.
    writeSkill(sourceRoot, 'work', 'v2')
    const stale = checkSkills({ sourceRoot, targets })
    expect(stale.ok).toBe(false)
    expect(stale.issues).toEqual([{ target: 'claude', kind: 'stale', skill: 'work' }])

    // Removing a source skill prunes only the managed copy, never the user's skill.
    rmSync(join(sourceRoot, 'debug'), { recursive: true, force: true })
    const updated = syncSkills({ sourceRoot, targets })
    expect(updated).toEqual({ installed: 0, updated: 1, unchanged: 0, pruned: 1, conflicts: [] })
    expect(checkSkills({ sourceRoot, targets })).toEqual({ ok: true, issues: [] })
    expect(existsSync(join(targets[0].dir, 'debug'))).toBe(false)
    expect(readFileSync(join(userSkillDir, 'SKILL.md'), 'utf8')).toBe('custom')

    // Clean removes managed copies and still leaves the user's skill intact.
    expect(cleanSkills({ targets })).toEqual({ removed: 1 })
    expect(existsSync(join(targets[0].dir, 'work'))).toBe(false)
    expect(readFileSync(join(userSkillDir, 'SKILL.md'), 'utf8')).toBe('custom')
  })

  it('refuses to run or prune installed copies when sourceRoot is missing or empty', () => {
    const sourceRoot = makeTempDir('moostack-src-')
    const targetRoot = makeTempDir('moostack-dst-')
    const targets = [{ name: 'claude', dir: join(targetRoot, '.claude', 'skills') }]

    writeSkill(sourceRoot, 'work', 'v1')
    syncSkills({ sourceRoot, targets })

    const emptyRoot = makeTempDir('moostack-empty-')
    expect(() => syncSkills({ sourceRoot: emptyRoot, targets })).toThrow(/contains no skills/)
    expect(() => checkSkills({ sourceRoot: emptyRoot, targets })).toThrow(/contains no skills/)
    expect(() => syncSkills({ sourceRoot: join(emptyRoot, 'missing'), targets })).toThrow(/does not exist/)
    expect(existsSync(join(targets[0].dir, 'work', 'SKILL.md'))).toBe(true)
  })

  it('refuses to overwrite an unmanaged same-named directory or file unless force is set', () => {
    const sourceRoot = makeTempDir('moostack-src-')
    const targetRoot = makeTempDir('moostack-dst-')
    const targets = [{ name: 'agents', dir: join(targetRoot, '.agents', 'skills') }]

    writeSkill(sourceRoot, 'work', 'repo-version')
    writeSkill(sourceRoot, 'review', 'repo-version')
    mkdirSync(join(targets[0].dir, 'work'), { recursive: true })
    writeFileSync(join(targets[0].dir, 'work', 'SKILL.md'), 'local-custom', 'utf8')
    writeFileSync(join(targets[0].dir, 'review'), 'not-a-dir', 'utf8')

    const blocked = syncSkills({ sourceRoot, targets })
    expect(blocked.conflicts.map((c) => c.skill)).toEqual(['review', 'work'])
    expect(readFileSync(join(targets[0].dir, 'work', 'SKILL.md'), 'utf8')).toBe('local-custom')
    expect(readFileSync(join(targets[0].dir, 'review'), 'utf8')).toBe('not-a-dir')

    const forced = syncSkills({ sourceRoot, targets, force: true })
    expect(forced.conflicts).toEqual([])
    expect(forced.updated).toBe(2)
    expect(checkSkills({ sourceRoot, targets })).toEqual({ ok: true, issues: [] })
  })

  it('detects shadowing home-folder copies across claude, agents, and codex skill dirs', () => {
    const fakeHome = makeTempDir('moostack-home-')
    mkdirSync(join(fakeHome, '.claude', 'skills', 'work'), { recursive: true })
    mkdirSync(join(fakeHome, '.codex', 'skills', 'review'), { recursive: true })
    mkdirSync(join(fakeHome, '.agents', 'skills', 'unrelated-skill'), { recursive: true })

    const hits = findShadowingGlobalSkills(['work', 'review', 'debug'], fakeHome)
    expect(hits).toEqual([
      { skill: 'work', path: join(fakeHome, '.claude', 'skills', 'work') },
      { skill: 'review', path: join(fakeHome, '.codex', 'skills', 'review') }
    ])
  })

  it('rejects target paths or ancestors that symlink or junction outside the repository root', () => {
    const sourceRoot = makeTempDir('moostack-src-')
    const repo = makeTempDir('moostack-repo-')
    const outside = makeTempDir('moostack-outside-')
    const linkType = process.platform === 'win32' ? 'junction' : 'dir'

    writeSkill(sourceRoot, 'work', 'repo-version')
    const outsideSkill = join(outside, 'work')
    mkdirSync(outsideSkill, { recursive: true })
    writeFileSync(join(outsideSkill, 'SKILL.md'), 'outside', 'utf8')
    writeFileSync(join(outsideSkill, MARKER_FILE), 'fake-stamp\n', 'utf8')

    // Case 1: .claude/skills itself links outside the repository.
    mkdirSync(join(repo, '.claude'), { recursive: true })
    symlinkSync(outside, join(repo, '.claude', 'skills'), linkType)
    const claudeTargets = resolveTargets({ targetSpec: 'claude', root: repo })

    expect(() => syncSkills({ sourceRoot, targets: claudeTargets })).toThrow(/symlink or junction/)
    expect(() => checkSkills({ sourceRoot, targets: claudeTargets })).toThrow(/symlink or junction/)
    expect(() => cleanSkills({ targets: claudeTargets })).toThrow(/symlink or junction/)
    expect(readFileSync(join(outsideSkill, 'SKILL.md'), 'utf8')).toBe('outside')

    // Case 2: ancestor .agents links outside the repository.
    symlinkSync(outside, join(repo, '.agents'), linkType)
    expect(() => assertContainedTarget(join(repo, '.agents', 'skills'), repo)).toThrow(/symlink or junction/)
  })

  it('resolves repo-local targets and rejects unknown targets', () => {
    const root = makeTempDir('moostack-targets-')
    expect(resolveTargets({ root }).map((t) => t.name)).toEqual(['claude', 'agents'])
    expect(resolveTargets({ targetSpec: 'claude', root })).toEqual([{ name: 'claude', dir: join(root, '.claude', 'skills'), root }])
    expect(() => resolveTargets({ targetSpec: 'mousse', root })).toThrow(/unknown target/)
    expect(() => resolveTargets({ targetSpec: 'nope', root })).toThrow(/unknown target/)
    expect(listSourceSkills(SKILLS_ROOT).some((s) => s.name === 'work')).toBe(true)
  })
})
