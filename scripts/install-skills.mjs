#!/usr/bin/env node
// Syncs moostack/skills/* into repo-local (gitignored) harness skill directories so Claude Code,
// Codex, OpenCode, Cursor, Antigravity and Mousse discover them natively without polluting home
// folders or going stale across pulls.
import { createHash } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgv, repoRoot } from './work-lib.mjs';

export const MARKER_FILE = '.moostack-managed';
export const ALL_TARGETS = ['claude', 'agents', 'codex', 'mousse'];
const GLOBAL_TARGETS = ['claude', 'agents', 'codex'];

const HELP = `Usage: node scripts/install-skills.mjs [options]

Syncs moostack/skills/* into harness skill folders (repo-local by default).

Options:
  --target <list>  comma-separated: claude, agents, codex, mousse, or all (default: all)
  --global         target user home (~/.claude/skills, ~/.agents/skills, ~/.codex/skills)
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

/** Resolves target names to `{ name, dir }` pairs for repo-local or `--global` installs. */
export function resolveTargets({ targetSpec = 'all', global = false, root = repoRoot(), home = homedir() } = {}) {
  const allowed = global ? GLOBAL_TARGETS : ALL_TARGETS;
  const requested = targetSpec === 'all'
    ? allowed
    : String(targetSpec).split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (requested.length === 0) throw new Error('at least one target is required');
  for (const name of requested) {
    if (!ALL_TARGETS.includes(name)) throw new Error(`unknown target: ${name} (expected ${ALL_TARGETS.join(', ')}, or all)`);
    if (global && !GLOBAL_TARGETS.includes(name)) {
      throw new Error(`target "${name}" is repo-local only (Mousse global skills live per profile)`);
    }
  }
  const base = global ? home : root;
  const paths = {
    claude: join(base, '.claude', 'skills'),
    agents: join(base, '.agents', 'skills'),
    codex: join(base, '.codex', 'skills'),
    mousse: join(base, '.mousse', 'skills')
  };
  return [...new Set(requested)].map((name) => ({ name, dir: paths[name] }));
}

function lstatSafe(path) {
  try {
    return lstatSync(path);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') return null;
    throw error;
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

/** Syncs all skills from `sourceRoot` into `targets`, preserving unmanaged skills. */
export function syncSkills({ sourceRoot, targets, force = false }) {
  const skills = listSourceSkills(sourceRoot);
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
        rmSync(dest, { recursive: true, force: true });
        cpSync(skill.dir, dest, { recursive: true });
        writeFileSync(join(dest, MARKER_FILE), `${skill.hash}\n`, 'utf8');
        summary.updated += 1;
      } else {
        cpSync(skill.dir, dest, { recursive: true });
        writeFileSync(join(dest, MARKER_FILE), `${skill.hash}\n`, 'utf8');
        summary.installed += 1;
      }
    }
  }
  return summary;
}

/** Checks whether `targets` contain up-to-date managed copies of every skill in `sourceRoot`. */
export function checkSkills({ sourceRoot, targets }) {
  const skills = listSourceSkills(sourceRoot);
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
export function cleanSkills({ targets }) {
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

function main() {
  const parsed = parseArgv(process.argv.slice(2), {
    bool: ['help', 'global', 'check', 'clean', 'force'],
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
    targets = resolveTargets({ targetSpec: parsed.value.target ?? 'all', global: Boolean(parsed.bool.global), root });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(2);
  }

  if (parsed.bool.clean) {
    const { removed } = cleanSkills({ targets });
    console.log(`cleaned ${removed} MooStack-managed skill folder(s) across ${targets.map((t) => t.name).join(', ')}`);
    process.exit(0);
  }

  if (parsed.bool.check) {
    const result = checkSkills({ sourceRoot, targets });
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

  const result = syncSkills({ sourceRoot, targets, force: Boolean(parsed.bool.force) });
  console.log(
    `synced moostack/skills -> ${targets.map((t) => t.dir).join(', ')} ` +
    `(installed: ${result.installed}, updated: ${result.updated}, unchanged: ${result.unchanged}, pruned: ${result.pruned})`
  );
  if (result.conflicts.length) {
    for (const c of result.conflicts) {
      console.error(`skipped unmanaged directory (${c.target}/${c.skill}): ${c.path}`);
    }
    console.error('Re-run with --force to replace unmanaged directories.');
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
