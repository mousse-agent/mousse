#!/usr/bin/env node
// Syncs moostack/skills/* into repo-local (gitignored) harness skill directories (.claude/skills
// and .agents/skills) so Claude Code, Codex, OpenCode, Cursor and Antigravity discover them
// natively without polluting home folders or breaking relative links to docs/.
import { createHash } from 'node:crypto';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgv, repoRoot } from './work-lib.mjs';

export const MARKER_FILE = '.moostack-managed';
export const ALL_TARGETS = ['claude', 'agents'];

const HELP = `Usage: node scripts/install-skills.mjs [options]

Syncs moostack/skills/* into repo-local gitignored harness folders (.claude/skills, .agents/skills).

Options:
  --target <list>  comma-separated: claude, agents, or all (default: all)
  --check          verify installed copies match moostack/skills without writing (exit 1 if stale)
  --clean          remove only MooStack-managed copies from the selected targets
  --force          overwrite existing unmanaged skill directories with the same name
  --help           this text

Managed copies carry a ${MARKER_FILE} stamp so re-syncing updates or prunes renamed skills
without touching unrelated skills in the same folder.
Exit codes: 0 ok, 1 stale or conflict, 2 usage error.`;

/** Deterministic SHA-256 of every file inside `dir`, excluding the managed marker file. */
export function hashSkillDir(dir) {
  const hash = createHash('sha256');
  const walk = (current) => {
    const entries = readdirSync(current).sort();
    for (const name of entries) {
      if (current === dir && name === MARKER_FILE) continue;
      const full = join(current, name);
      const stat = lstatSync(full);
      const rel = relative(dir, full).replace(/\\/g, '/');
      if (stat.isSymbolicLink()) throw new Error(`refusing symlink in skill directory: ${rel}`);
      if (stat.isDirectory()) {
        hash.update(`D:${rel}\n`);
        walk(full);
      } else if (stat.isFile()) {
        const bytes = readFileSync(full);
        hash.update(`F:${rel}:${bytes.length}\n`);
        hash.update(bytes);
        hash.update('\n');
      }
    }
  };
  walk(dir);
  return hash.digest('hex');
}

/** Lists valid skill directories (containing SKILL.md) under `sourceRoot`. */
export function listSourceSkills(sourceRoot) {
  if (!existsSync(sourceRoot)) return [];
  const skills = [];
  for (const name of readdirSync(sourceRoot).sort()) {
    const dir = join(sourceRoot, name);
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) continue;
    if (!existsSync(join(dir, 'SKILL.md'))) continue;
    skills.push({ name, dir, hash: hashSkillDir(dir) });
  }
  return skills;
}

function requireSourceSkills(sourceRoot) {
  if (!existsSync(sourceRoot)) throw new Error(`source skills directory does not exist: ${sourceRoot}`);
  const skills = listSourceSkills(sourceRoot);
  if (skills.length === 0) throw new Error(`source skills directory contains no skills (SKILL.md): ${sourceRoot}`);
  return skills;
}

/** Resolves repo-local target names to `{ name, dir, root }` descriptors. */
export function resolveTargets({ targetSpec = 'all', root = repoRoot() } = {}) {
  const requested = targetSpec === 'all'
    ? ALL_TARGETS
    : String(targetSpec).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (requested.length === 0) throw new Error('at least one target is required');
  for (const name of requested) {
    if (!ALL_TARGETS.includes(name)) throw new Error(`unknown target: ${name} (expected ${ALL_TARGETS.join(', ')}, or all)`);
  }
  const paths = {
    claude: join(root, '.claude', 'skills'),
    agents: join(root, '.agents', 'skills')
  };
  return [...new Set(requested)].map((name) => ({ name, dir: paths[name], root }));
}

function lstatSafe(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return null;
    throw error;
  }
}

function isWithinRoot(realRoot, realPath) {
  const a = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot;
  const b = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
  const rel = relative(a, b);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Verifies every existing ancestor of `targetDir` stays inside `boundaryRoot` and is not a
 * symlink or junction escaping the repository. Fails closed before any read/write/delete.
 */
export function assertContainedTarget(targetDir, boundaryRoot) {
  const realRoot = realpathSync(boundaryRoot);
  const absBoundary = resolve(boundaryRoot);
  const absTarget = resolve(targetDir);
  const rel = relative(absBoundary, absTarget);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`refusing target outside repository root: ${targetDir}`);
  }
  let current = absBoundary;
  for (const segment of rel.split(sep).filter(Boolean)) {
    current = join(current, segment);
    const stat = lstatSafe(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) {
      throw new Error(`refusing symlink or junction in target path: ${current}`);
    }
    if (!stat.isDirectory()) {
      throw new Error(`target path component is not a directory: ${current}`);
    }
    const realCurrent = realpathSync(current);
    if (!isWithinRoot(realRoot, realCurrent)) {
      throw new Error(`refusing target resolving outside repository: ${current} -> ${realCurrent}`);
    }
  }
}

function checkContainment(targets, fallbackRoot) {
  for (const target of targets) {
    const boundary = target.root ?? fallbackRoot;
    if (boundary) assertContainedTarget(target.dir, boundary);
  }
}

function readMarker(dir) {
  const path = join(dir, MARKER_FILE);
  const stat = lstatSafe(path);
  if (!stat?.isFile()) return null;
  return readFileSync(path, 'utf8').trim();
}

function isManagedDir(dir) {
  const stat = lstatSafe(dir);
  if (!stat?.isDirectory()) return false;
  return Boolean(lstatSafe(join(dir, MARKER_FILE))?.isFile());
}

/**
 * Stages a complete, stamped copy outside the harness skills folder (in its parent directory on
 * the same filesystem) before moving it into place, so an interrupted copy cannot leave an
 * unstamped directory behind.
 */
function installStagedCopy(skill, dest, targetDir) {
  const stageParent = dirname(targetDir);
  const staging = mkdtempSync(join(stageParent, '.moostack-stage-'));
  const stagedSkill = join(staging, skill.name);
  try {
    cpSync(skill.dir, stagedSkill, { recursive: true });
    writeFileSync(join(stagedSkill, MARKER_FILE), `${skill.hash}\n`, 'utf8');
    if (lstatSafe(dest)) rmSync(dest, { recursive: true, force: true });
    renameSync(stagedSkill, dest);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Finds same-named skills in home-folder skill roots that override or duplicate repo-local copies
 * (for example earlier copies from the old README instructions). Read-only.
 */
export function findShadowingGlobalSkills(skillNames, home = homedir()) {
  const roots = [
    join(home, '.claude', 'skills'),
    join(home, '.agents', 'skills'),
    join(home, '.codex', 'skills')
  ];
  const hits = [];
  for (const dir of roots) {
    if (!existsSync(dir)) continue;
    for (const name of skillNames) {
      const candidate = join(dir, name);
      if (lstatSafe(candidate)) hits.push({ skill: name, path: candidate });
    }
  }
  return hits;
}

/** Syncs all skills from `sourceRoot` into `targets`, preserving unmanaged skills. */
export function syncSkills({ sourceRoot, targets, force = false, root }) {
  const skills = requireSourceSkills(sourceRoot);
  checkContainment(targets, root);
  const wanted = new Map(skills.map((s) => [s.name, s]));
  const summary = { installed: 0, updated: 0, unchanged: 0, pruned: 0, conflicts: [] };

  for (const target of targets) {
    mkdirSync(target.dir, { recursive: true });
    for (const entry of readdirSync(target.dir).sort()) {
      if (wanted.has(entry)) continue;
      const dest = join(target.dir, entry);
      if (isManagedDir(dest)) {
        rmSync(dest, { recursive: true, force: true });
        summary.pruned += 1;
      }
    }
    for (const skill of skills) {
      const dest = join(target.dir, skill.name);
      const destStat = lstatSafe(dest);
      if (destStat) {
        const marker = destStat.isDirectory() ? readMarker(dest) : null;
        if (marker === null && !force) {
          summary.conflicts.push({ target: target.name, skill: skill.name, path: dest });
          continue;
        }
        if (marker === skill.hash && destStat.isDirectory() && hashSkillDir(dest) === skill.hash) {
          summary.unchanged += 1;
          continue;
        }
        installStagedCopy(skill, dest, target.dir);
        summary.updated += 1;
      } else {
        installStagedCopy(skill, dest, target.dir);
        summary.installed += 1;
      }
    }
  }
  return summary;
}

/** Checks whether `targets` contain up-to-date managed copies of every skill in `sourceRoot`. */
export function checkSkills({ sourceRoot, targets, root }) {
  const skills = requireSourceSkills(sourceRoot);
  checkContainment(targets, root);
  const wanted = new Map(skills.map((s) => [s.name, s]));
  const issues = [];

  for (const target of targets) {
    if (!existsSync(target.dir)) {
      issues.push({ target: target.name, kind: 'missing-dir', detail: target.dir });
      continue;
    }
    for (const entry of readdirSync(target.dir).sort()) {
      if (wanted.has(entry)) continue;
      const dest = join(target.dir, entry);
      if (isManagedDir(dest)) {
        issues.push({ target: target.name, kind: 'extra', skill: entry });
      }
    }
    for (const skill of skills) {
      const dest = join(target.dir, skill.name);
      const destStat = lstatSafe(dest);
      if (!destStat) {
        issues.push({ target: target.name, kind: 'missing', skill: skill.name });
        continue;
      }
      if (!destStat.isDirectory()) {
        issues.push({ target: target.name, kind: 'unmanaged', skill: skill.name });
        continue;
      }
      const marker = readMarker(dest);
      if (marker === null) {
        issues.push({ target: target.name, kind: 'unmanaged', skill: skill.name });
        continue;
      }
      if (marker !== skill.hash || hashSkillDir(dest) !== skill.hash) {
        issues.push({ target: target.name, kind: 'stale', skill: skill.name });
      }
    }
  }
  return { ok: issues.length === 0, issues };
}

/** Removes only MooStack-managed skill directories from `targets`. */
export function cleanSkills({ targets, root }) {
  checkContainment(targets, root);
  let removed = 0;
  for (const target of targets) {
    if (!existsSync(target.dir)) continue;
    for (const entry of readdirSync(target.dir).sort()) {
      const dest = join(target.dir, entry);
      if (isManagedDir(dest)) {
        rmSync(dest, { recursive: true, force: true });
        removed += 1;
      }
    }
  }
  return { removed };
}

function warnShadowingGlobals(sourceRoot) {
  const hits = findShadowingGlobalSkills(listSourceSkills(sourceRoot).map((s) => s.name));
  if (hits.length === 0) return;
  console.warn(`warning: ${hits.length} home-folder skill copy/link(s) share a MooStack skill name and can shadow repo-local copies in Claude Code or duplicate them in Codex:`);
  for (const hit of hits) console.warn(`  - ${hit.path}`);
  console.warn('Remove those home-folder entries to use this repository\'s copies.');
}

function main() {
  const parsed = parseArgv(process.argv.slice(2), {
    bool: ['help', 'check', 'clean', 'force'],
    value: ['target']
  });
  if (parsed.bool.help) {
    console.log(HELP);
    process.exit(0);
  }
  if (parsed.errors.length || parsed.positional.length) {
    for (const err of parsed.errors) console.error(err);
    if (parsed.positional.length) console.error(`unexpected argument(s): ${parsed.positional.join(' ')}`);
    process.exit(2);
  }
  if (parsed.bool.check && parsed.bool.clean) {
    console.error('--check and --clean cannot be combined');
    process.exit(2);
  }
  const root = repoRoot();
  const sourceRoot = resolve(root, 'moostack', 'skills');
  let targets;
  try {
    targets = resolveTargets({ targetSpec: parsed.value.target ?? 'all', root });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }

  try {
    if (parsed.bool.clean) {
      const { removed } = cleanSkills({ targets, root });
      console.log(`cleaned ${removed} MooStack-managed skill folder(s) across ${targets.map((t) => t.name).join(', ')}`);
      process.exit(0);
    }

    if (parsed.bool.check) {
      const result = checkSkills({ sourceRoot, targets, root });
      warnShadowingGlobals(sourceRoot);
      if (result.ok) {
        console.log(`OK: ${targets.map((t) => t.name).join(', ')} match moostack/skills`);
        process.exit(0);
      }
      for (const issue of result.issues) {
        console.log(`${issue.target}: ${issue.kind}${issue.skill ? ` ${issue.skill}` : ''}${issue.detail ? ` (${issue.detail})` : ''}`);
      }
      console.log('Run `node scripts/install-skills.mjs` to sync.');
      process.exit(1);
    }

    const result = syncSkills({ sourceRoot, targets, force: Boolean(parsed.bool.force), root });
    console.log(
      `synced moostack/skills -> ${targets.map((t) => t.dir).join(', ')} ` +
      `(installed: ${result.installed}, updated: ${result.updated}, unchanged: ${result.unchanged}, pruned: ${result.pruned})`
    );
    warnShadowingGlobals(sourceRoot);
    if (result.conflicts.length) {
      for (const c of result.conflicts) {
        console.error(`skipped unmanaged directory (${c.target}/${c.skill}): ${c.path}`);
      }
      console.error('Re-run with --force to replace unmanaged directories.');
      process.exit(1);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
