import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { fixtureGit as git } from './support/fixtureGit'

/** Folders `lstat` reports on another device, with everything below them: a drive or mount, which a test cannot make for real. */
const otherDevice = new Set<string>()
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const lstat = (async (path: Parameters<typeof actual.lstat>[0], options?: Parameters<typeof actual.lstat>[1]) => {
    const stat = await actual.lstat(path, options as never)
    const at = resolve(String(path))
    if (![...otherDevice].some((mount) => at === mount || at.startsWith(mount + sep))) return stat
    return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: typeof stat.dev === 'bigint' ? stat.dev + 1n : stat.dev + 1 })
  }) as typeof actual.lstat
  return { ...actual, default: { ...actual, lstat }, lstat }
})

const { checkTrimFolders, moveTrimFoldersAside, takeTrimNote, TrimJournal, writeTrimNote } = await import('../src/mms/worktree/dependencyTrim')

const roots: string[] = []
afterEach(() => { otherDevice.clear(); for (const root of roots.splice(0)) { try { chmodSync(join(root, 'repo'), 0o755) } catch { /* not changed */ } rmSync(root, { recursive: true, force: true }) } })

function write(path: string, content = 'x'): void {
  mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, content)
}

/** A repository whose `.gitignore` names every drop-list folder, and an `.env`, with one commit. */
function repository(): { root: string; repo: string; outside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-trim-'))); roots.push(root)
  const repo = join(root, 'repo'); mkdirSync(repo)
  git(repo, ['init', '-q']); git(repo, ['config', 'user.email', 'test@example.com']); git(repo, ['config', 'user.name', 'Test'])
  // `node_modules` without a slash also ignores a link of that name, as many projects write it.
  writeFileSync(join(repo, '.gitignore'), 'node_modules\ndist/\nbuild/\nout/\ntarget/\n.env\ncache/\n')
  write(join(repo, 'README.md'), 'readme')
  git(repo, ['add', '.']); git(repo, ['commit', '-q', '-m', 'base'])
  const outside = join(root, 'shared-modules'); write(join(outside, 'pkg', 'index.js'), 'shared')
  return { root, repo, outside }
}

describe('which folders a trim deletes', () => {
  // The inputs, one folder each: a wholly ignored node_modules at the top and deep down; one with a tracked file; dist
  // with and without a package.json beside it; build without one; target with a Cargo.toml; a dist that is a Git checkout
  // of its own, or holds one; a node_modules whose files may not be deleted; a node_modules that is a link; one on another drive; ignored things off the drop list (.env, cache/).
  it('takes only drop-list folders Git ignores whole, a link as a link, and nothing on another drive or in its own checkout', async () => {
    const { repo, outside } = repository()
    write(join(repo, 'node_modules', 'pkg', 'index.js'))
    write(join(repo, 'packages', 'a', 'package.json'), '{}'); write(join(repo, 'packages', 'a', 'node_modules', 'dep', 'index.js'))
    write(join(repo, 'partly', 'node_modules', 'kept.js'), 'tracked'); git(repo, ['add', '-f', 'partly/node_modules/kept.js']); git(repo, ['commit', '-q', '-m', 'track one'])
    write(join(repo, 'partly', 'node_modules', 'pkg', 'index.js'))
    write(join(repo, 'web', 'package.json'), '{}'); write(join(repo, 'web', 'dist', 'app.js'))
    write(join(repo, 'docs', 'dist', 'site.html'))
    write(join(repo, 'build', 'output.bin'))
    write(join(repo, 'crate', 'Cargo.toml'), '[package]'); write(join(repo, 'crate', 'target', 'debug', 'app'))
    mkdirSync(join(repo, 'linked')); symlinkSync(outside, join(repo, 'linked', 'node_modules'), 'dir')
    write(join(repo, 'device', 'node_modules', 'pkg', 'index.js')); otherDevice.add(join(repo, 'device', 'node_modules'))
    write(join(repo, 'site', 'package.json'), '{}'); write(join(repo, 'site', 'dist', '.git', 'HEAD'), 'ref: refs/heads/gh-pages'); write(join(repo, 'site', 'dist', 'index.html'))
    write(join(repo, 'web2', 'package.json'), '{}'); write(join(repo, 'web2', 'dist', 'pages', '.git'), 'gitdir: elsewhere'); write(join(repo, 'web2', 'dist', 'pages', 'index.html'))
    const closed = process.platform !== 'win32' && process.getuid?.() !== 0
    if (closed) { write(join(repo, 'closed', 'node_modules', 'pkg', 'index.js')); chmodSync(join(repo, 'closed', 'node_modules'), 0o555) }
    mkdirSync(join(repo, 'empty')); mkdirSync(join(repo, 'empty', 'node_modules'), { mode: 0o555 })
    write(join(repo, '.env'), 'SECRET=1'); write(join(repo, 'cache', 'blob'))

    // The root mount is above the worktree and holds it, as on any machine; it never stops a trim.
    const check = await checkTrimFolders(repo, ['/'])
    if (closed) chmodSync(join(repo, 'closed', 'node_modules'), 0o755)
    expect(check.folders.sort((a, b) => a.folder.localeCompare(b.folder))).toEqual([
      { folder: 'crate/target', link: false },
      { folder: 'empty/node_modules', link: false },
      { folder: 'linked/node_modules', link: true },
      { folder: 'node_modules', link: false },
      { folder: 'packages/a/node_modules', link: false },
      { folder: 'web/dist', link: false }
    ])
    expect(check.skipped.sort((a, b) => a.folder.localeCompare(b.folder))).toEqual([
      ...(closed ? [{ folder: 'closed/node_modules', reason: 'Mousse may not delete files in closed/node_modules' }] : []),
      { folder: 'device/node_modules', reason: 'device/node_modules is on another drive or mount' },
      { folder: 'site/dist', reason: 'site/dist is a Git checkout' },
      { folder: 'web2/dist', reason: 'web2/dist/pages is a Git checkout' }
    ])
  })

  it('trims nothing in a worktree with a mount inside it, even one above the folder', async () => {
    const { repo } = repository()
    write(join(repo, 'packages', 'pkg', 'package.json'), '{}'); write(join(repo, 'packages', 'pkg', 'node_modules', 'dep', 'index.js'))
    expect((await checkTrimFolders(repo, ['/'])).folders).toEqual([{ folder: 'packages/pkg/node_modules', link: false }])
    // A bind mount at packages/pkg: the folder below it looks like any other to lstat.
    expect(await checkTrimFolders(repo, ['/', join(repo, 'packages', 'pkg')])).toEqual({ folders: [], skipped: [{ folder: 'packages/pkg/node_modules', reason: 'The worktree holds a mount' }] })
  })
})

describe('the catalogue of folders a build or an install makes again', () => {
  const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# made by a tool'
  /** Each kind as its tool leaves it: the folder, what is in it, and the project file beside it when it needs one. */
  const KINDS: ReadonlyArray<{ folder: string; files: Record<string, string>; beside?: string }> = [
    ...['__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', '.nox'].map((folder) => ({ folder, files: { 'v/data': 'x', 'README.md': 'made by the tool' } })),
    ...['.next', '.nuxt', '.svelte-kit', '.parcel-cache', '.vite', '.angular'].map((folder) => ({ folder, files: { 'cache/data': 'x' }, beside: 'package.json' })),
    { folder: '.output', files: { 'nitro.json': '{}', 'server/index.mjs': 'x' }, beside: 'package.json' },
    { folder: '.turbo', files: { 'cache/a.tar.zst': 'x' }, beside: 'package.json' },
    { folder: 'dist', files: { 'index.html': 'x', 'robots.txt': 'x', 'main.js.LICENSE.txt': 'x', 'README.md': 'x', 'licenses/font/OFL.txt': 'x', 'about.html': 'x', 'about.txt': 'x', 'routes/uploads/index.js': 'x', 'auth/local.js': 'x', 'server/node_modules/dep/test/key.pem': 'x' }, beside: 'package.json' },
    { folder: 'target', files: { 'debug/app': 'x', 'debug/build/openssl-sys-1/out/certs/key.pem': 'x', 'package/app-1.0.0/NOTES.md': 'x', 'doc/COPYRIGHT.txt': 'x', 'x86_64-linux-android/release/build/a/out/notes.txt': 'x', '.rustc_info.json': '{}' }, beside: 'Cargo.toml' },
    { folder: 'target', files: { 'classes/App.class': 'x', 'classes/keys/test.pem': 'x', 'surefire-reports/AppTest.txt': 'x', 'app-1.0.jar': 'x' }, beside: 'pom.xml' },
    ...['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].flatMap((beside) => [
      { folder: 'build', files: { 'outputs/app.apk': 'x', 'outputs/logs/merger-report.txt': 'x', 'outputs/mapping/release/usage.txt': 'x', 'intermediates/symbols/R.txt': 'x' }, beside }, { folder: '.gradle', files: { '8.11.1/checksums/x.lock': 'x', 'file-system.probe': 'x' }, beside }
    ]),
    { folder: '.build', files: { 'build.db': 'x', 'debug/App': 'x' }, beside: 'Package.swift' },
    { folder: 'build', files: { 'app/outputs/app.apk': 'x' }, beside: 'pubspec.yaml' },
    { folder: '.dart_tool', files: { 'package_config.json': '{}' }, beside: 'pubspec.yaml' },
    { folder: 'cmake-out', files: { 'CMakeCache.txt': 'x', 'install_manifest.txt': 'x', Makefile: 'x', 'lib/CMakeFiles/progress.txt': 'x', 'Testing/Temporary/LastTest.log': 'x' }, beside: 'CMakeLists.txt' },
    { folder: 'py-env', files: { 'pyvenv.cfg': 'home = /usr/bin', 'bin/python': 'x', 'lib/python3/site-packages/certifi/cacert.pem': 'x', '.gitignore': '*' }, beside: 'requirements.txt' },
    { folder: 'tool-cache', files: { 'CACHEDIR.TAG': TAG, 'objects/a': 'x' } }
  ]
  /** A repository that ignores every kind by name (so also a link of that name), and `make` run for each kind in a folder of its own. */
  const holding = (make: (at: string, kind: typeof KINDS[number]) => void): { repo: string; outside: string; places: string[] } => {
    const { repo, outside } = repository()
    writeFileSync(join(repo, '.gitignore'), [...new Set(KINDS.map(({ folder }) => folder))].join('\n') + '\n')
    const places = KINDS.map((kind, index) => {
      make(join(repo, `p${index}`), kind)
      return `p${index}/${kind.folder}`
    })
    return { repo, outside, places }
  }
  const project = (at: string, { beside }: typeof KINDS[number]): void => { mkdirSync(at, { recursive: true }); if (beside) write(join(at, beside)) }
  const built = (at: string, { folder, files }: typeof KINDS[number]): void => { for (const [file, content] of Object.entries(files)) write(join(at, folder, file), content) }

  it('trims each kind that Git ignores whole', async () => {
    const { repo, places } = holding((at, kind) => { project(at, kind); built(at, kind) })
    const check = await checkTrimFolders(repo, ['/'])
    expect(check.skipped).toEqual([])
    expect(check.folders.map(({ folder }) => folder).sort()).toEqual([...places].sort())
  })

  it.each([
    ['it is tracked', (repo: string) => { git(repo, ['add', '-f', '.']) }],
    ['one file in it is tracked', (repo: string, places: string[]) => { for (const [index, place] of places.entries()) git(repo, ['add', '-f', `${place}/${Object.keys(KINDS[index]!.files)[0]}`]) }],
    ['it is a checkout', (repo: string, places: string[]) => { for (const place of places) write(join(repo, place, '.git', 'HEAD'), 'ref: refs/heads/main') }]
  ])('leaves each kind when %s', async (_state, change) => {
    const { repo, places } = holding((at, kind) => { project(at, kind); built(at, kind) })
    change(repo, places)
    expect((await checkTrimFolders(repo, ['/'])).folders).toEqual([])
  })

  it('leaves each kind when it is a link, which no build makes again', async () => {
    const { repo } = holding((at, kind) => {
      project(at, kind); built(join(at, '..', '..', 'elsewhere', basename(at)), kind)
      symlinkSync(join(at, '..', '..', 'elsewhere', basename(at), kind.folder), join(at, kind.folder), 'dir')
    })
    expect((await checkTrimFolders(repo, ['/'])).folders).toEqual([])
  })

  it('leaves each kind made from a project file when that file is not beside it', async () => {
    const { repo, places } = holding(built)
    expect((await checkTrimFolders(repo, ['/'])).folders.map(({ folder }) => folder).sort()).toEqual(places.filter((_place, index) => !KINDS[index]!.beside).sort())
  })

  // What people and agents put in ignored folders. The Cargo row is from a real `target` holding 116 notes and test logs.
  it.each<[string, Record<string, string>, string[]]>([
    ['an .env in dist', { 'package.json': '{}', 'dist/index.js': 'x', 'dist/.env': 'SECRET=1' }, []],
    ['a database in build', { 'package.json': '{}', 'build/index.js': 'x', 'build/app.sqlite3': 'x' }, []],
    ['a database deep in build', { 'package.json': '{}', 'build/bundle.js': 'x', 'build/data/app.sqlite3': 'x' }, []],
    ['settings deep in build', { 'package.json': '{}', 'build/bundle.js': 'x', 'build/conf/.env.local': 'x' }, []],
    ['a key deep in out', { 'package.json': '{}', 'out/index.js': 'x', 'out/a/b/c/id_ed25519': 'x' }, []],
    ['notes in dist', { 'package.json': '{}', 'dist/index.js': 'x', 'dist/notes.md': 'x' }, []],
    ['uploads deep in dist', { 'package.json': '{}', 'dist/index.js': 'x', 'dist/public/uploads/photo.jpg': 'x' }, []],
    ['a database a Cargo program left beside itself', { 'Cargo.toml': '', 'target/debug/app': 'x', 'target/debug/data/app.db': 'x', 'target/release/app': 'x' }, ['target/release']],
    ['notes deep in a Gradle build', { 'build.gradle': '', 'build/outputs/apk/app.apk': 'x', 'build/outputs/notes.md': 'x' }, []],
    ['a database deep in a Maven target', { 'pom.xml': '', 'target/classes/A.class': 'x', 'target/data/app.db': 'x' }, []],
    ['results deep in a CMake build', { 'CMakeLists.txt': '', 'cmake-out/CMakeCache.txt': 'x', 'cmake-out/run/results.csv': 'x' }, []],
    ['notes deep in a tagged cache', { 'tool-cache/CACHEDIR.TAG': TAG, 'tool-cache/a': 'x', 'tool-cache/b/notes.md': 'x' }, []],
    ['uploads in out', { 'package.json': '{}', 'out/index.js': 'x', 'out/uploads/photo.jpg': 'x' }, []],
    ['local settings in dist', { 'package.json': '{}', 'dist/index.js': 'x', 'dist/config.local.json': '{}' }, []],
    ['a signing key in a Gradle build', { 'build.gradle': '', 'build/outputs/app.apk': 'x', 'build/release.keystore': 'x' }, []],
    ['Turbo linked to a team', { 'package.json': '{}', '.turbo/cache/a': 'x', '.turbo/config.json': '{}' }, []],
    ['a Gradle home with its passwords', { 'build.gradle': '', '.gradle/caches/a': 'x', '.gradle/gradle.properties': 'x' }, []],
    ['notes in a Cargo target', { 'Cargo.toml': '', 'target/debug/app': 'x', 'target/release/app': 'x', 'target/aarch64-apple-darwin/a': 'x', 'target/pr2.md': 'x' }, ['target/aarch64-apple-darwin', 'target/debug', 'target/release']],
    ['saved builds in a Cargo target', { 'Cargo.toml': '', 'target/debug/app': 'x', 'target/bench/client-main': 'x' }, ['target/debug']],
    ['a script in a Maven target', { 'pom.xml': '', 'target/classes/A.class': 'x', 'target/run.sh': 'x' }, []],
    ['results in a CMake build', { 'CMakeLists.txt': '', 'cmake-out/CMakeCache.txt': 'x', 'cmake-out/results.csv': 'x' }, []],
    ['a program in a Python environment', { 'requirements.txt': '', 'py-env/pyvenv.cfg': 'x', 'py-env/bin/python': 'x', 'py-env/main.py': 'x' }, []],
    ['an edited checkout in a Python environment', { 'requirements.txt': '', 'py-env/pyvenv.cfg': 'x', 'py-env/src/lib/a.py': 'x' }, []],
    ['a Python environment nothing lists the packages of', { 'py-env/pyvenv.cfg': 'x', 'py-env/bin/python': 'x', 'py-env/CACHEDIR.TAG': TAG }, []],
    ['notes in a tagged cache', { 'tool-cache/CACHEDIR.TAG': TAG, 'tool-cache/a': 'x', 'tool-cache/notes.md': 'x' }, []],
    ['a cache tag that is not one', { 'tool-cache/CACHEDIR.TAG': 'cache', 'tool-cache/a': 'x' }, []],
    ['an .output that is not Nitro’s', { 'package.json': '{}', '.output/results.json': '{}' }, []],
    ['.cache and coverage', { 'package.json': '{}', '.cache/answers.json': '{}', 'coverage/lcov.info': 'x' }, []]
  ])('keeps %s', async (_what, files, trimmed) => {
    const { repo } = repository()
    writeFileSync(join(repo, '.gitignore'), ['dist', 'build', 'out', 'target', '.turbo', '.gradle', 'cmake-out', 'py-env', 'tool-cache', '.output', '.cache', 'coverage'].join('\n'))
    for (const [file, content] of Object.entries(files)) write(join(repo, file), content)
    const { folders } = await checkTrimFolders(repo, ['/'])
    expect(folders.map(({ folder }) => folder).sort()).toEqual(trimmed)
    await moveTrimFoldersAside(repo, folders, new TrimJournal(join(repo, '..', 'journal.json')), [])
    for (const file of Object.keys(files)) expect(existsSync(join(repo, file)), file).toBe(!trimmed.some((folder) => file.startsWith(`${folder}/`)))
  })

  it('keeps a folder a file was put in between the check and the rename', async () => {
    const { repo } = repository()
    write(join(repo, 'package.json'), '{}'); write(join(repo, 'dist', 'index.js'))
    const { folders } = await checkTrimFolders(repo, ['/'])
    expect(folders).toEqual([{ folder: 'dist', link: false }])
    write(join(repo, 'dist', '.env'), 'SECRET=1')
    expect((await moveTrimFoldersAside(repo, folders, new TrimJournal(join(repo, '..', 'journal.json')), [])).moved).toEqual([])
    expect(readFileSync(join(repo, 'dist', '.env'), 'utf8')).toBe('SECRET=1')
  })

  it.each([
    ['Package.swift', '.build', '.build/checkouts/parser'],
    ['CMakeLists.txt', 'cmake-out', 'cmake-out/_deps/parser-src'],
    ['pubspec.yaml', 'build', 'build/ios/SourcePackages/checkouts/parser'],
    ['package.json', 'node_modules', 'node_modules/custom'],
    ['package.json', 'node_modules', 'node_modules/.pnpm/custom@1/node_modules/@scope/custom/vendor/lib'],
    ['package.json', 'build', 'build/node_modules/custom'],
    ['requirements.txt', 'py-env', 'py-env/lib/python3/site-packages/custom'],
    ['package.json', '.next', '.next/cache/custom']
  ])('keeps what a build or an install made beside %s, %s, with the checkout %s in it, which a person may have worked in', async (beside, folder, checkout) => {
    const { repo } = repository()
    writeFileSync(join(repo, '.gitignore'), `${folder}\n`)
    write(join(repo, beside)); write(join(repo, folder, 'pyvenv.cfg')); write(join(repo, folder, 'CMakeCache.txt'))
    if (beside !== 'requirements.txt') rmSync(join(repo, folder, 'pyvenv.cfg')); else rmSync(join(repo, folder, 'CMakeCache.txt'))
    // A clone has a `.git` folder; a submodule and a worktree have a file.
    for (const git of ['.git/HEAD', '.git']) {
      rmSync(join(repo, checkout), { recursive: true, force: true }); write(join(repo, checkout, git), 'x')
      expect(await checkTrimFolders(repo, ['/']), git).toEqual({ folders: [], skipped: [{ folder, reason: `${checkout} is a Git checkout` }] })
    }
  })

  it('trims packages that link to a checkout elsewhere, which stays', async () => {
    const { repo, outside } = repository()
    write(join(repo, 'node_modules', 'dep', 'index.js')); write(join(outside, '.git', 'HEAD')); symlinkSync(outside, join(repo, 'node_modules', 'custom'), 'dir')
    const { folders } = await checkTrimFolders(repo, ['/'])
    const { moved } = await moveTrimFoldersAside(repo, folders, new TrimJournal(join(repo, '..', 'journal.json')), ['/'])
    expect(moved.map(({ folder }) => folder)).toEqual(['node_modules'])
    rmSync(moved[0]!.aside, { recursive: true })
    expect(existsSync(join(outside, '.git', 'HEAD'))).toBe(true)
  })

  it('trims a name the project added at any depth, project file or not, with the checkouts in it', async () => {
    const { repo } = repository()
    write(join(repo, 'docs', 'dist', 'site.html')); write(join(repo, 'a', 'cache', 'lib', '.git', 'HEAD'), 'ref: refs/heads/main')
    const { folders } = await checkTrimFolders(repo, ['/'], ['cache', 'dist'])
    expect(folders.map(({ folder }) => folder).sort()).toEqual(['a/cache', 'docs/dist'])
    expect((await moveTrimFoldersAside(repo, folders, new TrimJournal(join(repo, '..', 'journal.json')), ['/'])).skipped).toEqual([])
  })
})

it('tells the next turn that folders went because they were over the limit together', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mousse-trim-'))); roots.push(root)
  writeTrimNote(root, 'task', { trimmedAt: '2026-12-31T10:00:00.000Z', days: 0, folders: ['target'], cacheGb: 10 })
  expect(takeTrimNote(root, 'task')).toContain('removed target from this worktree on 2026-12-31 because rebuildable folders were over the 10 GB limit')
})

describe('moving folders aside', () => {
  it('removes a linked node_modules as a link and leaves what it points at', async () => {
    const { repo, outside } = repository()
    symlinkSync(outside, join(repo, 'node_modules'), 'dir')
    const journal = new TrimJournal(join(repo, '..', 'journal.json'))
    const moved = await moveTrimFoldersAside(repo, [{ folder: 'node_modules', link: true }], journal, [])
    expect(moved).toEqual({ moved: [], links: ['node_modules'], skipped: [] })
    expect(existsSync(join(repo, 'node_modules'))).toBe(false)
    expect(readFileSync(join(outside, 'pkg', 'index.js'), 'utf8')).toBe('shared')
  })

  // Windows refuses the rename while a file in the folder is open; here the folder above refuses it, which takes the same path.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('skips a folder whose rename fails, and leaves it and the journal as they were', async () => {
    const { repo } = repository()
    write(join(repo, 'node_modules', 'pkg', 'index.js'), 'dependency')
    const journal = new TrimJournal(join(repo, '..', 'journal.json'))
    chmodSync(repo, 0o555)
    let moved
    try { moved = await moveTrimFoldersAside(repo, [{ folder: 'node_modules', link: false }], journal, []) }
    finally { chmodSync(repo, 0o755) }
    expect(moved).toEqual({ moved: [], links: [], skipped: [{ folder: 'node_modules', reason: 'Files in node_modules are in use' }] })
    expect(readFileSync(join(repo, 'node_modules', 'pkg', 'index.js'), 'utf8')).toBe('dependency')
    expect(readdirSync(repo).filter((name) => name.includes('mousse-trim'))).toEqual([])
    expect(journal.list()).toEqual([])
  })
})
