/**
 * Bounded Windows packaged-CLI qualification.
 * Talks to the read-only win-unpacked candidate. Never installs OS startup,
 * never downloads a managed browser, never calls paid models.
 */
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { homedir } from 'node:os'
import { ensureConsoleCliExe } from '../../windows-console-exe.mjs'
import { loadLocalMmsClient } from '../../load-local-mms-client.mjs'
import { lastJson } from '../json-lines.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
export const REPO_ROOT = resolve(SCRIPT_DIR, '../../..')
export const PTY_ECHO_SCRIPT = join(
  REPO_ROOT,
  'tests/fixtures/agent-platform/package-windows/pty-echo.mjs'
)

export function nowIso() {
  return new Date().toISOString()
}

export function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (pid === process.pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : ''
    return code === 'EPERM'
  }
}

export async function sha256File(filePath) {
  const hash = createHash('sha256')
  await new Promise((resolveHash, reject) => {
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('error', reject)
    stream.on('end', resolveHash)
  })
  return hash.digest('hex').toUpperCase()
}

export async function waitUntil(label, timeoutMs, intervalMs, fn) {
  const started = Date.now()
  let last
  while (Date.now() - started < timeoutMs) {
    last = await fn()
    if (last) return last
    await sleep(intervalMs)
  }
  const extra = last && typeof last === 'object' ? ` last=${JSON.stringify(last)}` : ''
  throw new Error(`${label} timed out after ${timeoutMs}ms${extra}`)
}

function gitHeadSync(repoRoot = REPO_ROOT) {
  try {
    return execFileSync('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true
    }).trim()
  } catch (err) {
    return `unresolved: ${err instanceof Error ? err.message : String(err)}`
  }
}

export function listRelativeFiles(root, limit = 400) {
  if (!existsSync(root)) return []
  const out = []
  const stack = ['']
  while (stack.length && out.length < limit) {
    const rel = stack.pop()
    const full = rel ? join(root, rel) : root
    let entries
    try {
      entries = readdirSync(full, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = rel ? join(rel, entry.name) : entry.name
      if (entry.isDirectory()) stack.push(child)
      else out.push(child.replaceAll('\\', '/'))
      if (out.length >= limit) break
    }
  }
  return out.sort()
}

function snapshotTreeMetadata(root, limit = 1_000) {
  if (!existsSync(root)) return { exists: false, entries: 0, truncated: false, digest: null }
  const rows = []
  const stack = ['']
  while (stack.length && rows.length < limit) {
    const rel = stack.pop()
    const full = rel ? join(root, rel) : root
    let entries
    try {
      entries = readdirSync(full, { withFileTypes: true })
    } catch (err) {
      rows.push([rel, 'unreadable', err instanceof Error ? err.code || err.name : String(err)])
      continue
    }
    for (const entry of entries) {
      const child = rel ? join(rel, entry.name) : entry.name
      const normalized = child.replaceAll('\\', '/')
      if (entry.isDirectory()) {
        rows.push([normalized, 'directory'])
        stack.push(child)
      } else {
        try {
          const stat = lstatSync(join(root, child))
          rows.push([normalized, entry.isSymbolicLink() ? 'link' : 'file', stat.size, stat.mtimeMs])
        } catch (err) {
          rows.push([normalized, 'unreadable', err instanceof Error ? err.code || err.name : String(err)])
        }
      }
      if (rows.length >= limit) break
    }
  }
  rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])))
  return {
    exists: true,
    entries: rows.length,
    truncated: stack.length > 0,
    digest: createHash('sha256').update(JSON.stringify(rows)).digest('hex')
  }
}

function snapshotDefaultMousseState() {
  const home = homedir()
  const appData = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  return [
    join(home, '.mousse'),
    join(appData, 'mousse'),
    join(appData, 'Mousse')
  ].map((path) => ({ path, ...snapshotTreeMetadata(path) }))
}

export async function inspectPackage(packageDir) {
  const root = resolve(packageDir)
  const asar = join(root, 'resources', 'app.asar')
  const versionPath = join(root, 'version')
  const cliExe = join(root, 'mousse-cli.exe')
  const guiExe = join(root, 'Mousse.exe')
  const unpackedPty = join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty')
  const identity = {
    packageDir: root,
    cliExe,
    guiExe,
    asar,
    versionFile: existsSync(versionPath) ? readFileSync(versionPath, 'utf8').trim() : null,
    cliExeExists: existsSync(cliExe),
    guiExeExists: existsSync(guiExe),
    asarExists: existsSync(asar),
    asarBytes: existsSync(asar) ? statSync(asar).size : null,
    asarSha256: existsSync(asar) ? await sha256File(asar) : null,
    nodePtyUnpacked: existsSync(unpackedPty)
  }
  return identity
}

export function buildCliEnv(options) {
  if (!options.appDataDir || !options.localAppDataDir) {
    throw new Error('Task-owned APPDATA and LOCALAPPDATA directories are required')
  }
  const env = { ...process.env }
  env.MOUSSE_HOME = options.homeDir
  env.MOUSSE_CLI = '1'
  env.MOUSSE_ELECTRON_USER_DATA = options.userDataDir
  env.ELECTRON_NO_ATTACH_CONSOLE = '1'
  // Packaged CLI mode does not call app.setPath. Isolate Electron's default
  // %APPDATA%/<product> by pointing APPDATA at the task-owned tree instead of
  // passing --user-data-dir (workflow/browser reject unknown flags).
  env.APPDATA = options.appDataDir
  env.LOCALAPPDATA = options.localAppDataDir
  delete env.ELECTRON_RUN_AS_NODE
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY', 'CURSOR_API_KEY']) {
    delete env[key]
  }
  return env
}

export function spawnPackagedCli(options) {
  const {
    packageDir,
    homeDir,
    userDataDir,
    args,
    timeoutMs = 30_000,
    stdioLogs
  } = options
  const cliExe = join(packageDir, 'mousse-cli.exe')
  const argv = ['--cli', '--home', homeDir, ...args]
  const env = buildCliEnv({
    homeDir,
    userDataDir,
    appDataDir: options.appDataDir,
    localAppDataDir: options.localAppDataDir
  })
  const startedAt = Date.now()
  return new Promise((resolveSpawn) => {
    const child = spawn(cliExe, argv, {
      cwd: packageDir,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const stdoutChunks = []
    const stderrChunks = []
    child.stdout?.on('data', (chunk) => stdoutChunks.push(chunk))
    child.stderr?.on('data', (chunk) => stderrChunks.push(chunk))
    let settled = false
    const finish = (exitCode, signal, error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (stdioLogs) {
        writeFileSync(stdioLogs.stdout, stdout)
        writeFileSync(stdioLogs.stderr, stderr)
      }
      resolveSpawn({
        command: cliExe,
        argv,
        exitCode,
        signal,
        error: error ? String(error.message || error) : null,
        stdout,
        stderr,
        json: lastJson(stdout),
        durationMs: Date.now() - startedAt,
        pid: child.pid ?? null
      })
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) child.kill()
      } catch {
        /* ignore */
      }
      finish(null, 'timeout', new Error(`CLI timed out after ${timeoutMs}ms: ${args.join(' ')}`))
    }, timeoutMs)
    child.on('error', (error) => finish(null, null, error))
    child.on('exit', (code, signal) => finish(code, signal, null))
  })
}

function killExactPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return { attempted: false }
  if (pid === process.pid) throw new Error('Refusing to signal the qualification runner pid')
  if (!isProcessAlive(pid)) return { attempted: false, alive: false }
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    return {
      attempted: true,
      alive: isProcessAlive(pid),
      error: err instanceof Error ? err.message : String(err)
    }
  }
  return { attempted: true, alive: isProcessAlive(pid) }
}

export async function stopOwnedDaemon(ctx, options = {}) {
  const { homeDir, protocol } = ctx
  const pid = protocol.readOwnerRecord(homeDir)?.pid ?? null
  const result = await spawnPackagedCli({
    packageDir: ctx.packageDir,
    homeDir,
    userDataDir: ctx.userDataDir,
    appDataDir: ctx.appDataDir,
    localAppDataDir: ctx.localAppDataDir,
    args: ['--mode', 'json', 'service', 'stop'],
    timeoutMs: options.timeoutMs ?? 45_000,
    stdioLogs: options.logs
  })
  const stopped = result.exitCode === 0 && result.json?.stopped === true && result.json?.running === false
  if (stopped) {
    await sleep(200)
    return { ...result, ownedPid: pid, hardKill: null, stillAlive: pid ? isProcessAlive(pid) : false }
  }
  let hardKill = null
  if (options.allowExactPidKill && pid && isProcessAlive(pid)) {
    hardKill = killExactPid(pid)
    await sleep(300)
  }
  return {
    ...result,
    ownedPid: pid,
    hardKill,
    stillAlive: pid ? isProcessAlive(pid) : false
  }
}

function caseRecord(id, status, details) {
  return { id, status, ...details, at: nowIso() }
}

function countBy(files, predicate) {
  return files.filter(predicate).length
}

async function withClient(ctx, fn) {
  const { homeDir, protocol } = ctx
  const {
    LocalMmsClient, readOwnerRecord, PROFILES_V1_CAPABILITY, WORKFLOW_DEFINITIONS_CAPABILITY,
    BROWSER_SETUP_CAPABILITY, WORKFLOW_RUN_CAPABILITY
  } = protocol
  const owner = await waitUntil('owner endpoint', 10_000, 100, () => {
    const record = readOwnerRecord(homeDir)
    return record?.endpoint ? record : null
  })
  const client = new LocalMmsClient({
    homeDir,
    ownerToken: owner.token,
    endpoint: owner.endpoint,
    clientBuild: 'windows-qualification',
    requestedCapabilities: [
      PROFILES_V1_CAPABILITY, WORKFLOW_DEFINITIONS_CAPABILITY,
      BROWSER_SETUP_CAPABILITY, WORKFLOW_RUN_CAPABILITY
    ],
    requestTimeoutMs: 15_000
  })
  try {
    const hello = await client.connect()
    const status = await client.request('profiles.status', {})
    const profile = ctx.profileId || status.defaultProfileId
    if (profile) {
      await client.request('profiles.bind', { profile })
    }
    return await fn({ client, hello }, status)
  } finally {
    await client.close()
  }
}

async function waitForOwnedReady({ homeDir, protocol }, timeoutMs = 20_000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    const runtime = protocol.readRuntimeRecord(homeDir)
    const owner = protocol.readOwnerRecord(homeDir)
    if (runtime && owner?.endpoint && runtime.pid === owner.pid && runtime.token === owner.token) {
      return { pid: owner.pid, waitedMs: Date.now() - started }
    }
    await sleep(150)
  }
  return { waitedMs: timeoutMs }
}

async function waitPtyOutput(client, ptyId, needle, timeoutMs) {
  const started = Date.now()
  let scrollback = ''
  while (Date.now() - started < timeoutMs) {
    const alive = await client.request('pty.isAlive', { ptyId })
    const out = await client.request('pty.scrollback', { ptyId })
    scrollback = typeof out?.scrollback === 'string' ? out.scrollback : ''
    if (scrollback.includes(needle)) return { scrollback, alive: Boolean(alive?.alive) }
    await sleep(150)
  }
  throw new Error(`PTY output did not contain ${JSON.stringify(needle)}. last=${scrollback.slice(-500)}`)
}

export async function runWindowsPackageQualification(input) {
  if (process.platform !== 'win32') {
    throw new Error(`Windows package qualification requires win32, got ${process.platform}`)
  }
  const packageDir = resolve(input.packageDir)
  const workRoot = resolve(input.workRoot)
  assertNotDefaultUserHome(workRoot)
  // A win-unpacked folder has no mousse-cli.exe; the installer makes it. Make the same copy.
  ensureConsoleCliExe(packageDir)
  const startedAt = nowIso()
  const evidenceDir = join(workRoot, 'evidence')
  const logsDir = join(evidenceDir, 'logs')
  mkdirSync(logsDir, { recursive: true })
  const cases = []
  const defaultUserStateBefore = snapshotDefaultMousseState()
  const report = {
    ok: false,
    startedAt,
    finishedAt: null,
    worktreeSha: gitHeadSync(),
    repoRoot: REPO_ROOT,
    workRoot,
    evidenceDir,
    package: null,
    cases,
    resultCounts: { passed: 0, failed: 0, unsupported: 0 },
    ownedPids: [],
    defaultUserHomeTouched: null,
    defaultUserStateBefore,
    defaultUserStateAfter: null
  }
  let cleanCtx

  const push = (record) => {
    cases.push(record)
    if (record.status === 'passed') report.resultCounts.passed += 1
    else if (record.status === 'failed') report.resultCounts.failed += 1
    else report.resultCounts.unsupported += 1
  }

  try {
    const identity = await inspectPackage(packageDir)
    report.package = identity
    if (!identity.cliExeExists || !identity.asarExists) {
      push(caseRecord('package-identity', 'failed', {
        error: 'Packaged CLI or app.asar is missing',
        identity
      }))
      return report
    }
    push(caseRecord('package-identity', 'passed', { identity }))
    const protocol = await loadLocalMmsClient(REPO_ROOT)

    const cleanHome = join(workRoot, 'homes', 'clean')
    const cleanUserData = join(workRoot, 'electron-user-data', 'clean')
    const cleanAppData = join(workRoot, 'appdata', 'clean')
    const cleanLocalAppData = join(workRoot, 'localappdata', 'clean')
    mkdirSync(dirname(cleanHome), { recursive: true })
    mkdirSync(cleanHome)
    mkdirSync(cleanUserData, { recursive: true })
    mkdirSync(cleanAppData, { recursive: true })
    mkdirSync(cleanLocalAppData, { recursive: true })

    cleanCtx = {
      packageDir,
      homeDir: cleanHome,
      userDataDir: cleanUserData,
      appDataDir: cleanAppData,
      localAppDataDir: cleanLocalAppData,
      protocol
    }

    const help = await spawnPackagedCli({
      ...cleanCtx,
      args: ['--help'],
      timeoutMs: 30_000,
      stdioLogs: { stdout: join(logsDir, 'help.stdout.txt'), stderr: join(logsDir, 'help.stderr.txt') }
    })
    push(caseRecord('cli-help', help.exitCode === 0 && /mousse-cli/.test(help.stdout) ? 'passed' : 'failed', {
      exitCode: help.exitCode,
      durationMs: help.durationMs,
      error: help.error,
      stderr: help.stderr.slice(0, 2000)
    }))

    const version = await spawnPackagedCli({
      ...cleanCtx,
      args: ['--version'],
      timeoutMs: 30_000,
      stdioLogs: { stdout: join(logsDir, 'version.stdout.txt'), stderr: join(logsDir, 'version.stderr.txt') }
    })
    push(caseRecord('cli-version', version.exitCode === 0 && /mousse-cli/.test(version.stdout) ? 'passed' : 'failed', {
      exitCode: version.exitCode,
      stdout: version.stdout.trim(),
      durationMs: version.durationMs,
      error: version.error,
      stderr: version.stderr.slice(0, 2000)
    }))

    const statusStopped = await spawnPackagedCli({
      ...cleanCtx,
      args: ['--mode', 'json', 'service', 'status'],
      timeoutMs: 30_000,
      stdioLogs: { stdout: join(logsDir, 'status-stopped.stdout.txt'), stderr: join(logsDir, 'status-stopped.stderr.txt') }
    })
    const stoppedOk =
      statusStopped.exitCode === 0 &&
      statusStopped.json?.running === false &&
      statusStopped.json?.ready === false &&
      statusStopped.json?.home === cleanHome
    push(caseRecord('service-status-stopped', stoppedOk ? 'passed' : 'failed', {
      exitCode: statusStopped.exitCode,
      json: statusStopped.json,
      durationMs: statusStopped.durationMs,
      error: statusStopped.error,
      stderr: statusStopped.stderr.slice(0, 2000)
    }))

    const start = await spawnPackagedCli({
      ...cleanCtx,
      args: ['--mode', 'json', 'service', 'start'],
      timeoutMs: 45_000,
      stdioLogs: { stdout: join(logsDir, 'service-start.stdout.txt'), stderr: join(logsDir, 'service-start.stderr.txt') }
    })
    let startOk = start.exitCode === 0 && start.json?.started === true && Number.isInteger(start.json?.pid)
    let startLate = null
    if (!startOk) {
      startLate = await waitForOwnedReady(cleanCtx)
      if (startLate.pid) {
        startOk = true
        start.json = start.json || {
          started: true,
          pid: startLate.pid,
          lateReady: true,
          waitedMs: startLate.waitedMs
        }
      }
    }
    const startPid = start.json?.pid || startLate?.pid
    if (startPid) report.ownedPids.push(startPid)
    push(caseRecord('service-start', start.exitCode === 0 && Number.isInteger(start.json?.pid) && !start.json?.lateReady ? 'passed' : 'failed', {
      exitCode: start.exitCode,
      json: start.json,
      lateReady: startLate,
      durationMs: start.durationMs,
      error: start.error,
      stderr: start.stderr.slice(0, 4000)
    }))

    if (!startOk) {
      const diagnose = await spawnPackagedCli({
        ...cleanCtx,
        args: ['--mode', 'json', 'service', 'run'],
        timeoutMs: 20_000,
        stdioLogs: { stdout: join(logsDir, 'service-run-diagnose.stdout.txt'), stderr: join(logsDir, 'service-run-diagnose.stderr.txt') }
      })
      push(caseRecord('service-start-diagnose-run', 'failed', {
        note: 'Foreground service run after failed start, for logs only',
        exitCode: diagnose.exitCode,
        stdout: diagnose.stdout.slice(0, 4000),
        stderr: diagnose.stderr.slice(0, 8000),
        error: diagnose.error
      }))
      await stopOwnedDaemon(cleanCtx, {
        timeoutMs: 20_000,
        allowExactPidKill: true,
        logs: { stdout: join(logsDir, 'cleanup-stop.stdout.txt'), stderr: join(logsDir, 'cleanup-stop.stderr.txt') }
      }).catch(() => undefined)
      return report
    }

    try {
      const auth = await withClient(cleanCtx, async (session) => {
        const health = await session.client.request('health', {})
        const capabilities = await session.client.request('capabilities', {})
        return { hello: session.hello, health, capabilities }
      })
      const authOk =
        auth.hello?.kind === 'hello_ok' &&
        Array.isArray(auth.hello?.capabilities) &&
        auth.hello.capabilities.includes(protocol.PROFILES_V1_CAPABILITY) &&
        auth.health &&
        Array.isArray(auth.capabilities?.methods)
      push(caseRecord('authenticated-local-client', authOk ? 'passed' : 'failed', {
        hello: {
          protocolVersion: auth.hello?.protocolVersion,
          instanceId: auth.hello?.instanceId,
          capabilities: auth.hello?.capabilities
        },
        health: auth.health,
        methodCount: auth.capabilities?.methods?.length ?? 0
      }))
    } catch (err) {
      push(caseRecord('authenticated-local-client', 'failed', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined
      }))
    }

    try {
      const isolation = await withClient(cleanCtx, async (session) => {
        const listed = await session.client.request('profiles.list', {})
        const created = await session.client.request('profiles.create', {
          displayName: 'Q04 Alice',
          slug: 'q04-alice'
        })
        const defaultId = listed.defaultProfileId
        const aliceId = created.profile?.id
        await session.client.request('profiles.bind', { profile: defaultId })
        await session.client.request('settings.set', {
          partial: { appearance: { theme: 'dark' } }
        })
        await session.client.request('profiles.bind', { profile: aliceId })
        await session.client.request('settings.set', {
          partial: { appearance: { theme: 'light' } }
        })
        const aliceSettings = await session.client.request('settings.get', {})
        await session.client.request('profiles.bind', { profile: defaultId })
        const defaultGet = await session.client.request('settings.get', {})
        const after = await session.client.request('profiles.list', {})
        const files = {
          authAtInstall: existsSync(join(cleanHome, 'auth.json')),
          authInAlice: existsSync(join(cleanHome, 'profiles', aliceId, 'auth.json')),
          aliceConf: existsSync(join(cleanHome, 'profiles', aliceId, 'mousse.conf')),
          defaultConf: existsSync(join(cleanHome, 'profiles', defaultId, 'mousse.conf'))
        }
        return {
          defaultId,
          aliceId,
          profileCount: after.profiles?.length,
          slugs: (after.profiles || []).map((row) => row.slug),
          defaultTheme: defaultGet.settings?.appearance?.theme,
          aliceTheme: aliceSettings.settings?.appearance?.theme,
          files
        }
      })
      const ok =
        isolation.profileCount === 2 &&
        isolation.slugs.includes('q04-alice') &&
        isolation.defaultTheme === 'dark' &&
        isolation.aliceTheme === 'light' &&
        isolation.files.authInAlice === false &&
        isolation.files.aliceConf === true
      push(caseRecord('clean-profile-create-isolation', ok ? 'passed' : 'failed', isolation))
    } catch (err) {
      push(caseRecord('clean-profile-create-isolation', 'failed', {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined
      }))
    }

    const configList = await spawnPackagedCli({
      ...cleanCtx,
      args: ['--mode', 'json', 'config', 'list'],
      timeoutMs: 45_000,
      stdioLogs: { stdout: join(logsDir, 'config-list.stdout.txt'), stderr: join(logsDir, 'config-list.stderr.txt') }
    })
    push(caseRecord('config-list', configList.exitCode === 0 && configList.json && typeof configList.json === 'object' ? 'passed' : 'failed', {
      exitCode: configList.exitCode,
      keys: configList.json && typeof configList.json === 'object' ? Object.keys(configList.json) : [],
      durationMs: configList.durationMs,
      error: configList.error,
      stderr: configList.stderr.slice(0, 4000)
    }))

    const workflowList = await spawnPackagedCli({
      ...cleanCtx,
      args: ['--mode', 'json', 'workflow', 'list'],
      timeoutMs: 45_000,
      stdioLogs: { stdout: join(logsDir, 'workflow-list.stdout.txt'), stderr: join(logsDir, 'workflow-list.stderr.txt') }
    })
    const workflowOk =
      workflowList.exitCode === 0 &&
      workflowList.json &&
      (Array.isArray(workflowList.json) ||
        Array.isArray(workflowList.json.workflows) ||
        workflowList.json.kind === 'definitions')
    push(caseRecord('workflow-list', workflowOk ? 'passed' : 'failed', {
      exitCode: workflowList.exitCode,
      json: workflowList.json,
      durationMs: workflowList.durationMs,
      error: workflowList.error,
      stderr: workflowList.stderr.slice(0, 4000)
    }))

    const browserBefore = listRelativeFiles(join(cleanHome, 'browser-binaries'))
    const browserStatus = await spawnPackagedCli({
      ...cleanCtx,
      args: ['--mode', 'json', 'browser', 'status'],
      timeoutMs: 45_000,
      stdioLogs: { stdout: join(logsDir, 'browser-status.stdout.txt'), stderr: join(logsDir, 'browser-status.stderr.txt') }
    })
    const browserAfter = listRelativeFiles(join(cleanHome, 'browser-binaries'))
    const statusJson = browserStatus.json
    const missingOk =
      browserStatus.exitCode === 0 &&
      statusJson &&
      statusJson.availability &&
      statusJson.availability !== 'ready' &&
      !statusJson.operation &&
      browserAfter.length === browserBefore.length
    push(caseRecord('browser-status-missing-no-autoinstall', missingOk ? 'passed' : 'failed', {
      exitCode: browserStatus.exitCode,
      availability: statusJson?.availability,
      canInstall: statusJson?.canInstall,
      operation: statusJson?.operation ?? null,
      message: statusJson?.message,
      browserBinariesBefore: browserBefore,
      browserBinariesAfter: browserAfter,
      durationMs: browserStatus.durationMs,
      error: browserStatus.error,
      stderr: browserStatus.stderr.slice(0, 4000)
    }))

    try {
      const pty = await withClient(cleanCtx, async (session) => {
        const createdThread = await session.client.request('threads.create', {
          name: 'q04-pty-thread'
        })
        const threadId = createdThread.thread?.id
        if (!threadId) throw new Error('threads.create did not return a thread id')
        const command = `& ${quotePowerShell(process.execPath)} ${quotePowerShell(PTY_ECHO_SCRIPT)}; exit`
        const created = await session.client.request('pty.create', {
          threadId,
          agentId: 'q04-fixture',
          cwd: workRoot,
          command
        })
        const ptyId = created.ptyId
        if (!ptyId) throw new Error('pty.create did not return ptyId')
        await waitPtyOutput(session.client, ptyId, 'Q04-PTY-READY', 20_000)
        await session.client.request('pty.write', { ptyId, data: 'hello-q04\r' })
        const echoed = await waitPtyOutput(session.client, ptyId, 'Q04-PTY-ECHO:hello-q04', 15_000)
        let alive = echoed.alive
        const exitDeadline = Date.now() + 8_000
        while (alive && Date.now() < exitDeadline) {
          const state = await session.client.request('pty.isAlive', { ptyId })
          alive = Boolean(state?.alive)
          if (!alive) break
          await sleep(150)
        }
        if (alive) {
          await session.client.request('pty.kill', { ptyId })
          const killDeadline = Date.now() + 8_000
          while (alive && Date.now() < killDeadline) {
            const state = await session.client.request('pty.isAlive', { ptyId })
            alive = Boolean(state?.alive)
            if (!alive) break
            await sleep(150)
          }
        }
        return {
          threadId,
          ptyId,
          scrollbackTail: echoed.scrollback.slice(-800),
          aliveAfter: alive,
          killed: !alive
        }
      })
      const ptyOk = pty.scrollbackTail.includes('Q04-PTY-ECHO:hello-q04') && pty.killed
      push(caseRecord('native-pty-spawn-write-exit', ptyOk ? 'passed' : 'failed', pty))
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const unsupported = /node-pty|conpty|spawn.*fail|not a function|Cannot find module/i.test(message)
      push(caseRecord('native-pty-spawn-write-exit', unsupported ? 'unsupported' : 'failed', {
        error: message,
        stack: err instanceof Error ? err.stack : undefined
      }))
    }

    const firstPid = start.json.pid
    const stop = await stopOwnedDaemon(cleanCtx, {
      timeoutMs: 45_000,
      allowExactPidKill: false,
      logs: { stdout: join(logsDir, 'service-stop.stdout.txt'), stderr: join(logsDir, 'service-stop.stderr.txt') }
    })
    const stopOk = stop.exitCode === 0 && stop.json?.stopped === true && stop.stillAlive === false
    push(caseRecord('service-stop-join', stopOk ? 'passed' : 'failed', {
      exitCode: stop.exitCode,
      json: stop.json,
      ownedPid: stop.ownedPid,
      stillAlive: stop.stillAlive,
      durationMs: stop.durationMs,
      error: stop.error,
      stderr: stop.stderr.slice(0, 4000)
    }))

    const restart = await spawnPackagedCli({
      ...cleanCtx,
      args: ['--mode', 'json', 'service', 'start'],
      timeoutMs: 45_000,
      stdioLogs: { stdout: join(logsDir, 'service-restart.stdout.txt'), stderr: join(logsDir, 'service-restart.stderr.txt') }
    })
    if (restart.json?.pid) report.ownedPids.push(restart.json.pid)
    let restartState = null
    if (restart.exitCode === 0 && restart.json?.started === true) {
      try {
        restartState = await withClient(cleanCtx, async (session) => {
          const listed = await session.client.request('profiles.list', {})
          const threads = await session.client.request('threads.list', {})
          return {
            profileCount: listed.profiles?.length,
            slugs: (listed.profiles || []).map((row) => row.slug),
            defaultProfileId: listed.defaultProfileId,
            threadCount: threads.threads?.length,
            pid: restart.json.pid,
            previousPid: firstPid
          }
        })
      } catch (err) {
        restartState = { error: err instanceof Error ? err.message : String(err) }
      }
    }
    const restartOk =
      restart.exitCode === 0 &&
      restart.json?.started === true &&
      restart.json?.pid !== firstPid &&
      restartState?.profileCount === 2 &&
      countBy(listRelativeFiles(cleanHome), (path) => path === 'auth.json' || path.endsWith('/auth.json')) <= 1
    push(caseRecord('service-restart-no-duplicate-profiles', restartOk ? 'passed' : 'failed', {
      exitCode: restart.exitCode,
      json: restart.json,
      restartState,
      authCopies: listRelativeFiles(cleanHome).filter((path) => path.endsWith('auth.json')),
      durationMs: restart.durationMs,
      error: restart.error,
      stderr: restart.stderr.slice(0, 4000)
    }))

    await stopOwnedDaemon(cleanCtx, {
      timeoutMs: 45_000,
      allowExactPidKill: true,
      logs: { stdout: join(logsDir, 'service-stop-after-restart.stdout.txt'), stderr: join(logsDir, 'service-stop-after-restart.stderr.txt') }
    })

  } catch (err) {
    push(caseRecord('runner-unhandled', 'failed', {
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack : undefined
    }))
  } finally {
    if (cleanCtx) {
      try {
        await stopOwnedDaemon(cleanCtx, {
          timeoutMs: 20_000,
          allowExactPidKill: true,
          logs: {
            stdout: join(logsDir, 'final-stop.stdout.txt'),
            stderr: join(logsDir, 'final-stop.stderr.txt')
          }
        })
      } catch {
        const pid = cleanCtx.protocol.readOwnerRecord(cleanCtx.homeDir)?.pid
        if (pid) killExactPid(pid)
      }
    }
    for (const pid of report.ownedPids) {
      if (isProcessAlive(pid) && pid !== process.pid) killExactPid(pid)
    }
    const residualOwnedPids = report.ownedPids.filter((pid) => isProcessAlive(pid))
    push(caseRecord('owned-process-cleanup', residualOwnedPids.length === 0 ? 'passed' : 'failed', {
      ownedPids: report.ownedPids,
      residualOwnedPids
    }))
    report.defaultUserStateAfter = snapshotDefaultMousseState()
    report.defaultUserHomeTouched =
      JSON.stringify(report.defaultUserStateBefore) !== JSON.stringify(report.defaultUserStateAfter)
    push(caseRecord('default-user-state-unchanged', report.defaultUserHomeTouched ? 'failed' : 'passed', {
      before: report.defaultUserStateBefore,
      after: report.defaultUserStateAfter
    }))
    report.finishedAt = nowIso()
    report.ok = report.resultCounts.failed === 0
    writeFileSync(join(evidenceDir, 'report.json'), JSON.stringify(report, null, 2))
  }
  return report
}

function quotePowerShell(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

function assertNotDefaultUserHome(workRoot) {
  const home = homedir()
  const resolved = resolve(workRoot)
  const forbidden = [
    resolve(home, '.mousse'),
    resolve(home, 'AppData', 'Roaming', 'mousse'),
    resolve(home, 'AppData', 'Roaming', 'Mousse'),
    resolve(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'mousse')
  ]
  if (resolved === home) {
    throw new Error('Refusing to use the user profile directory as MOUSSE_HOME')
  }
  for (const path of forbidden) {
    const prefix = path.endsWith('\\') ? path : `${path}\\`
    if (resolved === path || resolved.toLowerCase().startsWith(prefix.toLowerCase())) {
      throw new Error(`Refusing to use default user Mousse home or AppData: ${resolved}`)
    }
  }
}

export function parseRunnerArgs(args) {
  const { values } = parseArgs({
    args,
    options: {
      package: { type: 'string' },
      'work-root': { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  })
  if (values.help) return { help: true }
  if (!values.package || !values['work-root']) {
    throw new Error('--package and --work-root are required')
  }
  return { packageDir: values.package, workRoot: values['work-root'] }
}
