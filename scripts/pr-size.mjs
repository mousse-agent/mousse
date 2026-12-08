#!/usr/bin/env node
// Gives a pull request one size label (size:XS to size:XXL) from its changed lines.
//
// Counting rule: `git diff --numstat --ignore-all-space --ignore-blank-lines base...head`,
// added plus deleted lines. Binary files count 0. Test files (tests/, __tests__/, *.test.*,
// *.spec.*) are left out when any non-test lines count. If none count, use the test lines.
// Git detects renames, and any edits to a renamed file are classified by the destination path.
//
// The workflow runs this file from the base branch. The PR head is fetched only as git data
// for the diff; nothing from it is checked out or run.
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const SIZE_LABELS = [
  { name: 'size:XS', min: 0, color: '0e8a16', range: '0-9' },
  { name: 'size:S', min: 10, color: '5ebd3e', range: '10-29' },
  { name: 'size:M', min: 30, color: 'fbca04', range: '30-99' },
  { name: 'size:L', min: 100, color: 'fe7d37', range: '100-499' },
  { name: 'size:XL', min: 500, color: 'd93f0b', range: '500-999' },
  { name: 'size:XXL', min: 1000, color: 'b60205', range: '1000+' }
].map((label) => ({
  ...label,
  description: `${label.range} changed lines, ignoring whitespace; tests count if no non-test lines count.`
}));

const TEST_PATH = /(?:^tests\/|(?:^|\/)__tests__\/|\.(?:test|spec)\.[^/]+$)/;

const DIFF_FLAGS = [
  '--numstat', '-z', '--ignore-all-space', '--ignore-blank-lines', '--find-renames', '--no-ext-diff', '--no-textconv'
];

export function sizeLabelFor(lines) {
  let chosen = SIZE_LABELS[0];
  for (const label of SIZE_LABELS) if (lines >= label.min) chosen = label;
  return chosen.name;
}

/** Which size labels to remove and whether to add the wanted one; other labels are never touched. */
export function labelChanges(currentNames, wanted) {
  const managed = new Set(SIZE_LABELS.map((label) => label.name.toLowerCase()));
  const wantedKey = wanted.toLowerCase();
  return {
    remove: currentNames.filter((name) => managed.has(name.toLowerCase()) && name.toLowerCase() !== wantedKey),
    add: !currentNames.some((name) => name.toLowerCase() === wantedKey)
  };
}

export function measure(base, head, run = git) {
  const records = run(['diff', ...DIFF_FLAGS, `${base}...${head}`, '--']).split('\0');
  let nonTest = 0;
  let tests = 0;
  for (let i = 0; i < records.length - 1; i++) {
    const [, added, deleted, path] = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(records[i]);
    // A rename has an empty path followed by separate source and destination records.
    if (!path) i += 2;
    const destination = path || records[i];
    if (added === '-') continue; // Binary file.
    const lines = Number(added) + Number(deleted);
    if (TEST_PATH.test(destination)) tests += lines;
    else nonTest += lines;
  }
  return { total: tests + nonTest, tests, lines: nonTest || tests };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
}

async function api(method, path, body) {
  const response = await fetch(`${process.env.GITHUB_API_URL || 'https://api.github.com'}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${process.env.GITHUB_TOKEN}`,
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!response.ok && !(method === 'DELETE' && response.status === 404)) {
    throw Object.assign(new Error(`${method} ${path}: ${response.status} ${await response.text()}`), { status: response.status });
  }
  if (method === 'GET') return response.json();
}

async function ensureLabel(repo, label) {
  try {
    await api('POST', `/repos/${repo}/labels`, { name: label.name, color: label.color, description: label.description });
    console.log(`Created label ${label.name}`);
  } catch (error) {
    if (error.status !== 422) throw error; // 422: it already exists.
  }
}

async function main(env) {
  const repo = env.GITHUB_REPOSITORY;
  const number = Number(env.PR_NUMBER);
  if (!repo || !Number.isSafeInteger(number) || number < 1) {
    throw new Error('GITHUB_REPOSITORY and PR_NUMBER are required.');
  }
  const pullPath = `/repos/${repo}/pulls/${number}`;
  let pull = await api('GET', pullPath);
  let current;
  let wanted;
  // The size is published only for the base and head it was measured against. A base that moved meanwhile is measured
  // again, a few times at most.
  for (let attempt = 0; ; attempt++) {
    if (pull.state !== 'open') return;
    const base = pull.base.sha;
    if (!/^[0-9a-f]{40}$/.test(base)) {
      throw new Error('Invalid PR base SHA.');
    }
    const headRef = `refs/remotes/pr-size/${number}`;
    git(['fetch', '--no-tags', '--quiet', 'origin', base, `+refs/pull/${number}/head:${headRef}`]);
    const head = git(['rev-parse', headRef]).trim();

    const size = measure(base, head);
    wanted = sizeLabelFor(size.lines);
    console.log(`PR #${number} ${base.slice(0, 9)}...${head.slice(0, 9)}: ${size.total} lines, ${size.tests} in tests; sized by ${size.lines} -> ${wanted}`);

    current = await api('GET', pullPath);
    if (current.state !== 'open' || current.base.ref !== pull.base.ref || current.head.sha !== head) {
      console.log('PR changed during size calculation.');
      return;
    }
    if (current.base.sha === base) break;
    if (attempt >= 2) {
      console.log('PR base kept moving during size calculation.');
      return;
    }
    console.log('PR base moved during size calculation; measuring again.');
    pull = current;
  }
  const changes = labelChanges(current.labels.map((label) => label.name), wanted);
  if (changes.add) {
    await ensureLabel(repo, SIZE_LABELS.find((label) => label.name === wanted));
    await api('POST', `/repos/${repo}/issues/${number}/labels`, { labels: [wanted] });
    console.log(`Added ${wanted}`);
  }
  for (const name of changes.remove) {
    await api('DELETE', `/repos/${repo}/issues/${number}/labels/${encodeURIComponent(name)}`);
    console.log(`Removed ${name}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
