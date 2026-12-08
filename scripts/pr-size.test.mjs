import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { labelChanges, measure, sizeLabelFor } from './pr-size.mjs';

test('uses the size tier on both sides of each cutoff', () => {
  const cases = [
    [0, 'XS'], [9, 'XS'], [10, 'S'], [29, 'S'], [30, 'M'], [99, 'M'],
    [100, 'L'], [499, 'L'], [500, 'XL'], [999, 'XL'], [1000, 'XXL']
  ];
  for (const [lines, tier] of cases) assert.equal(sizeLabelFor(lines), `size:${tier}`, `${lines} lines`);
});

test('replaces stale tiers and preserves ready and other labels', () => {
  assert.deepEqual(labelChanges(['ready', 'bug', 'size:custom', 'size:xs', 'size:XL'], 'size:M'), {
    remove: ['size:xs', 'size:XL'], add: true
  });
  assert.deepEqual(labelChanges(['ready', 'size:m'], 'size:M'), { remove: [], add: false });
});

test('sizes the PR diff from the merge base and updates only size labels', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mousse-pr-size-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const write = (path, content) => {
    const fullPath = join(root, path);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  };
  const commit = () => {
    git(['add', '.']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture']);
    return git(['rev-parse', 'HEAD']).trim();
  };

  git(['init', '-q']);
  write('src/code.ts', 'let x = 1;\n');
  write('src/format.ts', 'let y = 1;\n');
  write('src/old-name.ts', 'rename fixture\n'.repeat(12));
  const ancestor = commit();
  write('base-only.txt', 'Only on the base branch\n');
  const base = commit();
  git(['checkout', '--quiet', '--detach', ancestor]);

  write('src/format.ts', 'let  y = 1;\n\n');
  write('image.bin', Buffer.from([0, 1, 2]));
  git(['mv', 'src/old-name.ts', 'src/new-name.ts']);
  assert.equal(measure(base, commit(), git).lines, 0);

  write('tests/fixture.txt', 'test fixture\n'.repeat(10));
  write('src/__tests__/fixture.txt', 'test fixture\n');
  write('scripts/tool.test.mjs', 'test case\n');
  write('src/tool.spec.ts', 'test case\n');
  assert.equal(measure(base, commit(), git).lines, 13);

  write('src/code.ts', 'let x = 2;\n');
  const head = commit();
  const mixed = measure(base, head, git);
  assert.equal(mixed.tests, 13);
  assert.equal(mixed.lines, 2);

  git(['update-ref', 'refs/pull/42/head', head]);
  git(['remote', 'add', 'origin', root]);
  git(['checkout', '--quiet', '--detach', base]);
  const labels = new Set(['ready', 'bug', 'size:S']);
  const server = createServer(async (request, response) => {
    const route = `${request.method} ${decodeURIComponent(request.url)}`;
    const send = (status, body) => response.writeHead(status).end(body && JSON.stringify(body));
    switch (route) {
      case 'GET /repos/test/repo/pulls/42':
        return send(200, {
          state: 'open', base: { sha: base, ref: 'master' }, head: { sha: head },
          labels: [...labels].map((name) => ({ name }))
        });
      case 'POST /repos/test/repo/labels':
        return send(201);
      case 'POST /repos/test/repo/issues/42/labels': {
        const body = await Array.fromAsync(request);
        for (const name of JSON.parse(Buffer.concat(body).toString()).labels) labels.add(name);
        return send(200);
      }
      case 'DELETE /repos/test/repo/issues/42/labels/size:S':
        labels.delete('size:S');
        return send(200);
      default:
        return send(404);
    }
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./pr-size.mjs', import.meta.url))], {
    cwd: root,
    timeout: 10_000,
    env: {
      ...process.env, GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_REPOSITORY: 'test/repo', GITHUB_TOKEN: 'test-token', PR_NUMBER: '42'
    }
  });
  assert.deepEqual(labels, new Set(['ready', 'bug', 'size:XS']));
  assert.equal(git(['rev-parse', 'HEAD']).trim(), base);
});

test('measures again when the base moves during the size calculation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mousse-pr-size-base-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  const commit = (path, content) => {
    writeFileSync(join(root, path), content);
    git(['add', '.']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'fixture']);
    return git(['rev-parse', 'HEAD']).trim();
  };
  git(['init', '-q']);
  const oldBase = commit('code.ts', 'let x = 1;\n');
  // The base gains 50 lines the head already has: against the old base they would count.
  const newBase = commit('merged.ts', 'line\n'.repeat(50));
  const head = commit('code.ts', 'let x = 2;\n');
  git(['update-ref', 'refs/pull/7/head', head]);
  git(['remote', 'add', 'origin', root]);
  git(['checkout', '--quiet', '--detach', oldBase]);

  const labels = new Set(['ready']);
  let reads = 0;
  const server = createServer(async (request, response) => {
    const route = `${request.method} ${decodeURIComponent(request.url)}`;
    const send = (status, body) => response.writeHead(status).end(body && JSON.stringify(body));
    if (route === 'GET /repos/test/repo/pulls/7') {
      // The base moves after the first read.
      const base = reads++ === 0 ? oldBase : newBase;
      return send(200, { state: 'open', base: { sha: base, ref: 'master' }, head: { sha: head }, labels: [...labels].map((name) => ({ name })) });
    }
    if (route === 'POST /repos/test/repo/labels') return send(201);
    if (route === 'POST /repos/test/repo/issues/7/labels') {
      const body = await Array.fromAsync(request);
      for (const name of JSON.parse(Buffer.concat(body).toString()).labels) labels.add(name);
      return send(200);
    }
    return send(404);
  });
  t.after(() => server.close());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  await promisify(execFile)(process.execPath, [fileURLToPath(new URL('./pr-size.mjs', import.meta.url))], {
    cwd: root,
    timeout: 10_000,
    env: {
      ...process.env, GITHUB_API_URL: `http://127.0.0.1:${server.address().port}`,
      GITHUB_REPOSITORY: 'test/repo', GITHUB_TOKEN: 'test-token', PR_NUMBER: '7'
    }
  });
  assert.equal(reads, 3);
  assert.deepEqual(labels, new Set(['ready', 'size:XS']));
});
