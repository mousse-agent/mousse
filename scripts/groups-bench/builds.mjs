// What the bench runs: the builds `prepare` made, with the revision each came from. A run refuses files that changed
// since, so its report always names what it really tested.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Failed, hold, Missing, run } from './lib.mjs'

export const root = resolve(import.meta.dirname, '../..')
/** Everything the bench keeps, outside Git. */
export const work = join(root, '.mousse-dev/groups-bench')
const folder = join(work, 'builds')
const manifest = join(folder, 'builds.json')
const client = join(root, 'native/spaces-client')
const files = {
  desktop: [join(root, 'out'), join(client, 'target/package')],
  server: [join(folder, 'mousse-spaces')],
  phone: [join(folder, 'phone.apk')],
  keys: [join(folder, 'keys.apk')],
  managed: [join(folder, 'managed/mousse-spaces-client'), join(folder, 'managed/mousse-helper')],
  load: [join(folder, 'groups-load')]
}
export const PARTS = Object.keys(files)
/** What every run with the apps uses. `managed` is for a managed run too, and `load` with the server for a load run. */
export const ALWAYS = PARTS.filter((part) => !['managed', 'load'].includes(part))

/** One hash over files, or over every file of a folder with its name. */
function hashOf(paths) {
  const hash = createHash('sha256')
  const add = (path, name) => hash.update(`${name}\0`).update(createHash('sha256').update(readFileSync(path)).digest())
  for (const path of paths) {
    if (!existsSync(path)) return undefined
    if (!statSync(path).isDirectory()) add(path, '')
    else
      for (const entry of readdirSync(path, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort())
        add(entry, entry.slice(path.length))
  }
  return hash.digest('hex')
}

export async function revision(checkout) {
  const git = (...args) => run('git', ['-C', checkout, ...args])
  return { commit: (await git('rev-parse', 'HEAD')).trim(), changed: (await git('status', '--porcelain')).trim() !== '' }
}

/** The Spaces and Net commits in a folder of their checkouts: what a build made there is made of. */
async function sourcesIn(checkouts) {
  const commits = {}
  for (const [name, checkout] of [['spaces', 'mousse-spaces'], ['net', 'mousse-net']]) {
    const { commit, changed } = await revision(join(checkouts, checkout))
    if (changed) throw new Failed(`${join(checkouts, checkout)} has changes of its own`)
    commits[name] = commit
  }
  return commits
}

const pins = () => ({ spaces: readFileSync(join(client, 'SPACES_COMMIT'), 'utf8').trim(), net: readFileSync(join(client, 'NET_COMMIT'), 'utf8').trim() })

const enginePin = () => readFileSync(join(root, 'native/net-helper/ENGINE_COMMIT'), 'utf8').trim()

/**
 * Which builds are not made of the Spaces and Net commits this checkout pins. Parts can be built one at a time, so each
 * may be just as it was prepared and still belong to another protocol than the others.
 */
export function disagreeing(builds, pinned, parts) {
  // The phone's test keys have nothing of Spaces in them.
  return parts.filter((part) => part !== 'keys').flatMap((part) =>
    ['spaces', 'net'].filter((name) => builds[part]?.sources?.[name] !== pinned[name])
      .map((name) => `${part} has mousse-${name} ${builds[part]?.sources?.[name]?.slice(0, 12) ?? 'of an unknown commit'}, not ${pinned[name].slice(0, 12)}`)
  )
}

/**
 * Runs `act` while the builds of this checkout stay as they are (`use`, any number at once) or belong to it alone
 * (`change`). Another checkout has its own.
 */
export async function withBuilds(how, act, file = join(work, 'builds.lock')) {
  mkdirSync(dirname(file), { recursive: true })
  const release = await hold(file, { shared: how === 'use', busy: how === 'use' ? 'the builds are being prepared; run again when that is done' : 'a bench of this checkout is using the builds; prepare again when it is done' })
  try {
    return await act()
  } finally {
    await release()
  }
}

const read = () => (existsSync(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')) : {})

/** The prepared builds of `parts` and where they are. Throws `Missing` with everything that has to be prepared first. */
export function preparedBuilds(parts) {
  const all = read()
  const builds = Object.fromEntries(parts.map((part) => [part, all[part]]))
  const wrong = parts.filter((part) => !builds[part] || hashOf(files[part]) !== builds[part].sha256)
  if (wrong.length) throw new Missing(`not prepared, or changed since: ${wrong.join(', ')}. See "Prepare" in docs/groups-bench.md`)
  const others = disagreeing(builds, pins(), parts)
  if (builds.managed && builds.managed.helper !== enginePin()) others.push('managed has another networking helper than this checkout pins')
  if (others.length) throw new Missing(`the builds do not belong together: ${others.join('; ')}. Prepare those parts again`)
  const [managedClient, helper] = files.managed
  return { builds, server: files.server[0], phone: files.phone[0], keys: files.keys[0], load: files.load[0], client: builds.managed ? managedClient : join(client, 'target/package/mousse-spaces-client'), helper }
}

const GiB = 2 ** 30
export function needSpace(path, gigabytes) {
  const { bavail, bsize } = statfsSync(path)
  if (bavail * bsize < gigabytes * GiB) throw new Missing(`less than ${gigabytes} GB is free in ${path}`)
}

/** Builds the named parts one after the other, each with its log, and writes down what they came from. */
export const prepare = (options) => withBuilds('change', () => build(options))

async function build({ parts, phone: given }) {
  needSpace(root, 20)
  needSpace(tmpdir(), 8)
  const phone = given && resolve(given)
  if (parts.includes('phone')) {
    if (!phone) throw new Missing('--phone <folder of a mousse-client checkout> says which phone app to build')
    const preparer = join(phone, 'scripts/prepare-spaces.mjs')
    if (!existsSync(preparer)) throw new Missing(`${phone} is not a mousse-client checkout`)
    const theirs = readFileSync(preparer, 'utf8')
    if (!Object.values(pins()).every((commit) => theirs.includes(commit))) throw new Missing('the phone checkout uses another Spaces or Net revision than this one')
  }
  for (const [part, checkout] of [['desktop', root], ['phone', phone]]) if (parts.includes(part) && !existsSync(join(checkout, 'node_modules'))) throw new Missing(`run "npm ci" in ${checkout} first`)
  mkdirSync(folder, { recursive: true })
  const env = { ...process.env, PATH: `${join(homedir(), '.cargo/bin')}:${process.env.PATH}`, VITE_MOUSSE_GROUPS_PREVIEW: '1', CARGO_INCREMENTAL: '0' }
  // A build folder shared with another checkout can hold the other's code.
  delete env.CARGO_TARGET_DIR
  delete env.CARGO_BUILD_BUILD_DIR
  if (parts.includes('phone') || parts.includes('keys')) {
    // Only here: it needs an npm package, and a load run does without any.
    env.ANDROID_HOME = (await import('./phone.mjs')).findSdk()
    if (!env.JAVA_HOME) throw new Missing('JAVA_HOME must name a JDK 21')
    env.PATH = `${join(env.JAVA_HOME, 'bin')}:${env.PATH}`
  }
  const make = { desktop, server, phone: phoneApp, keys, managed, load }
  for (const part of parts) {
    const started = Date.now()
    process.stdout.write(`${part} ... `)
    const log = join(folder, part + '.log')
    writeFileSync(log, '')
    const note = (build) => writeFileSync(manifest, JSON.stringify({ ...read(), [part]: build }, null, 2) + '\n')
    // Not prepared until it is done: a build cut off halfway may still be writing.
    note(undefined)
    note({ ...(await make[part]({ env, phone, log })), sha256: hashOf(files[part]) })
    console.log(`${Math.round((Date.now() - started) / 1000)} s`)
  }
}

async function tool(program, args, { log, ...options }) {
  const out = openSync(log, 'a')
  try {
    const code = await new Promise((done, fail) => spawn('nice', [program, ...args], { stdio: ['ignore', out, out], ...options }).once('error', fail).once('close', done))
    if (code !== 0) throw new Failed(`${program} ${args.slice(0, 3).join(' ')} failed (${code}). The end of ${log}:\n${readFileSync(log, 'utf8').trimEnd().split('\n').slice(-15).join('\n')}`)
  } finally {
    closeSync(out)
  }
}

/** Checks out the pinned Spaces and Net sources and builds the desktop app's Groups client from them. */
const groupsClient = ({ env, log }) => tool(process.execPath, ['scripts/build-spaces-client.mjs', '--require'], { cwd: root, env, log })

async function desktop({ env, log }) {
  await tool('npm', ['run', 'build'], { cwd: root, env, log })
  await groupsClient({ env, log })
  return { ...(await revision(root)), sources: await sourcesIn(join(client, 'source')) }
}

const TARGET = 'x86_64-unknown-linux-gnu'
/**
 * Builds the program `name` of the workspace `source` and gives where it is. The target is always named, so that this
 * place does not depend on the caller's Cargo settings (`CARGO_BUILD_TARGET`) and never holds an earlier build instead.
 */
export async function cargo(name, { source, folder, release = false, env, log }) {
  await tool('cargo', ['build', ...(release ? ['--release'] : []), '--locked', '-p', name, '--target', TARGET, '--target-dir', folder], { cwd: source, env, log })
  return join(folder, TARGET, release ? 'release' : 'debug', name)
}

/** The pinned sources, which the client's build made and verified. It is run first when they are not there yet. */
async function sources({ env, log }) {
  const checkouts = join(client, 'source')
  const pinned = pins()
  const there = existsSync(join(checkouts, 'mousse-spaces/.git')) && existsSync(join(checkouts, 'mousse-net/.git')) && (await sourcesIn(checkouts))
  if (there?.spaces !== pinned.spaces || there?.net !== pinned.net) await groupsClient({ env, log })
  return { source: join(checkouts, 'mousse-spaces'), sources: await sourcesIn(checkouts) }
}

/** The server of the same Spaces commit as the client. */
async function server({ env, log }) {
  const { source, sources: from } = await sources({ env, log })
  // Beside the client's own build, in this checkout.
  copyFileSync(await cargo('mousse-spaces', { source, folder: join(client, 'target/cargo'), release: true, env, log }), files.server[0])
  return { ...(await revision(source)), sources: from }
}

/** The people of a load run: a program of this checkout, made of the pinned sources of the client and of the store. */
async function load({ env, log }) {
  const { sources: from } = await sources({ env, log })
  copyFileSync(await cargo('groups-load', { source: join(import.meta.dirname, 'load-client'), folder: join(client, 'target/cargo'), release: true, env, log }), files.load[0])
  return { ...(await revision(root)), sources: from }
}

/**
 * Debug builds of the two programs through which the desktop app reaches Plus and a hosted server: the same sources as
 * the release builds. Only a debug build takes a Plus on this computer without a certificate (mousse-net
 * `check_plus_url`) and a root certificate of one's own for a hosted server (mousse-spaces-client `hostedRoots`).
 */
async function managed({ env, log }) {
  const source = join(client, 'source/mousse-spaces')
  if (!existsSync(source)) throw new Missing('prepare desktop first: it fetches the Spaces sources')
  mkdirSync(join(folder, 'managed'), { recursive: true })
  copyFileSync(await cargo('mousse-spaces-client', { source, folder: join(client, 'target/cargo'), env, log }), files.managed[0])

  const engine = join(folder, 'managed/mousse-net')
  const commit = enginePin()
  if (!existsSync(join(engine, '.git'))) await tool('git', ['init', '-q', engine], { env, log })
  const git = (...args) => tool('git', ['-C', engine, ...args], { env, log })
  await git('fetch', '-q', process.env.MOUSSE_NET_REPO || 'https://github.com/mousse-agent/mousse-net.git', commit)
  await git('checkout', '-q', '--detach', commit)
  const { changed } = await revision(engine)
  if (changed) throw new Failed(`${engine} has changes of its own`)
  copyFileSync(await cargo('mousse-helper', { source: engine, folder: join(folder, 'managed/cargo'), env, log }), files.managed[1])
  return { ...(await revision(source)), sources: await sourcesIn(join(client, 'source')), helper: commit }
}

async function phoneApp({ env, phone, log }) {
  await tool('npm', ['run', 'cap:sync'], { cwd: phone, env, log })
  await tool('bash', ['scripts/build-rust-android.sh'], { cwd: phone, env: { ...env, ABIS: 'x86_64' }, log })
  await tool('sh', ['./gradlew', ':app:assembleDebug', '--console=plain'], { cwd: join(phone, 'android'), env, log })
  copyFileSync(join(phone, 'android/app/build/outputs/apk/debug/app-debug.apk'), files.phone[0])
  return { ...(await revision(phone)), sources: await sourcesIn(join(phone, 'native/spaces-sources')) }
}

/** The small test APK that makes the phone's device key (keymaker/MakeKey.java), signed with the same debug key as the app. */
async function keys({ env, log }) {
  const source = join(import.meta.dirname, 'keymaker')
  const newest = (name) => join(env.ANDROID_HOME, name, readdirSync(join(env.ANDROID_HOME, name)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1))
  const tools = newest('build-tools')
  const android = join(newest('platforms'), 'android.jar')
  const cwd = join(folder, 'keymaker')
  rmSync(cwd, { recursive: true, force: true })
  mkdirSync(cwd)
  const options = { cwd, env, log }
  await tool('javac', ['-source', '17', '-target', '17', '-cp', android, '-d', cwd, join(source, 'MakeKey.java')], options)
  await tool(join(tools, 'd8'), ['--lib', android, '--min-api', '26', '--output', cwd, 'com/ryspa/mousse/benchkeys/MakeKey.class'], options)
  await tool(join(tools, 'aapt2'), ['link', '-I', android, '--manifest', join(source, 'AndroidManifest.xml'), '-o', 'unsigned.apk'], options)
  await tool('jar', ['--update', '--no-manifest', '--file', 'unsigned.apk', 'classes.dex'], options)
  await tool(join(tools, 'zipalign'), ['-f', '4', 'unsigned.apk', 'keys.apk'], options)
  await tool(join(tools, 'apksigner'), ['sign', '--ks', join(homedir(), '.android/debug.keystore'), '--ks-pass', 'pass:android', 'keys.apk'], options)
  copyFileSync(join(cwd, 'keys.apk'), files.keys[0])
  return revision(root)
}
