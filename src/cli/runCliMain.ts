import { readFileSync } from 'fs'
import { createRequire } from 'module'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { ensureWindowsConsoleTty, LOGOUT_REMOVED, parseArgs, RETIRED_LOGOUT } from './parseArgs'
import { exitWithError } from './output'
import { ROOT_HELP, commandHelp } from './help'
import { resolveMousseHome } from './paths'
import { stripCliModeArgs } from './cliLaunch'
import { isSshProxyArgv } from './fastpath/sshProxy'

/**
 * Shared CLI entry used by standalone `out/cli/index.js` and packaged `Mousse.exe --cli`.
 */
export async function runCliMain(argv: string[] = process.argv.slice(2)): Promise<void> {
  // The editor proxy for the entries that have no early dispatch of their own (the standalone CLI executable).
  // Its stdout is the tunnel: nothing below may print before it.
  const plain = stripCliModeArgs(argv)
  if (isSshProxyArgv(plain)) {
    const { runSshProxy } = await import('./fastpath/sshProxy')
    process.exitCode = await runSshProxy(plain)
    return
  }
  // Electron on Windows often leaves stdin/stdout.isTTY false on a real console.
  ensureWindowsConsoleTty()
  // The packaged entry sets it from the app; a checkout run reads package.json. The daemon and
  // provider clients inherit it.
  process.env.MOUSSE_VERSION ||= readPackageVersion()

  const args = parseArgs(stripCliModeArgs(argv))
  const globals = args.globals

  if (globals.homeDir) {
    resolveMousseHome(globals.homeDir)
  }

  if (globals.version) {
    if (globals.mode === 'json') {
      const { CONTRACT_VERSIONS } = await import('../mms/contractVersions')
      process.stdout.write(`${JSON.stringify({ version: process.env.MOUSSE_VERSION, contracts: CONTRACT_VERSIONS }, null, 2)}\n`)
    } else {
      process.stdout.write(`mousse-cli ${process.env.MOUSSE_VERSION}\n`)
    }
    return
  }

  if (globals.help && !args.command) {
    process.stdout.write(ROOT_HELP)
    return
  }

  if (globals.help && args.command) {
    const help = commandHelp(args.command)
    if (help) {
      process.stdout.write(help)
      return
    }
  }

  try {
    // Each command's module, and what only it uses, loads when that command runs: an agent's quick read
    // does not pay for loading the networking, workflow or chat code.
    switch (args.command) {
      case 'workflow':
      case 'workflows':
        await (await import('./commands/workflow')).runWorkflow(args)
        break
      case 'browser':
        await (await import('./commands/browser')).runBrowser(args)
        break
      // `schedule` is the older name of `automation`, kept as an alias.
      case 'automation':
      case 'schedule':
        await (await import('./commands/automation')).runAutomation(args)
        break
      case 'approvals':
        await (await import('./commands/approvals')).runApprovals(args)
        break
      case 'threads':
        await (await import('./commands/threads')).runThreads(args)
        break
      case 'agents':
        await (await import('./commands/agents')).runAgents(args)
        break
      case 'engine':
        await (await import('./commands/engine')).runEngine(args)
        break
      case 'config':
        await (await import('./commands/config')).runConfig(args)
        break
      case 'storage':
        await (await import('./commands/storage')).runStorage(args)
        break
      case 'profile':
        await (await import('./commands/profile')).runProfile(args)
        break
      case 'diagnostics':
        await (await import('./commands/diagnostics')).runDiagnostics(args)
        break
      case 'service':
        await (await import('./commands/service')).runService(args)
        break
      case 'relay':
        await (await import('./commands/relay')).runRelay(args)
        break
      case 'update':
        await (await import('./commands/update')).runUpdate(args)
        break
      case 'net':
        await (await import('./commands/net')).runNet(args)
        break
      case 'net-engine':
        // `net-engine ssh` with nothing after it is what Add over SSH runs on this computer (1b M10, served by
        // `netEngine.ssh.serve`); every other `net-engine` command is the M12 command line.
        if (args.subcommand === 'ssh' && !args.positional.length) {
          const { runNetEngineCommand } = await import('./commands/netEngineSsh')
          await runNetEngineCommand(args)
        } else await (await import('./commands/netEngine')).runNetEngine(args)
        break
      case 'bridge': {
        const { isBridgeHubCommand, runBridgeHubCommand } = await import('./commands/bridge')
        if (isBridgeHubCommand(args)) {
          await runBridgeHubCommand(args)
        } else {
          await (await import('./commands/net')).runBridge(args)
        }
        break
      }
      case 'spaces':
        await (await import('./commands/spaces')).runSpacesCommand(args)
        break
      case 'bots':
        await (await import('./commands/bots')).runBotsCommand(args)
        break
      case 'control':
      case 'connections':
      case 'login': {
        const { runDeprecatedControl } = await import('./commands/deprecatedControl')
        runDeprecatedControl(args)
        break
      }
      case 'workspace':
      case 'publish':
      case 'undo':
      case 'revert-code':
      case 'redo':
      case 'fork':
      case 'operation':
        await (await import('./commands/threadActions')).runThreadActionCommand(args)
        break
      case RETIRED_LOGOUT:
        exitWithError(LOGOUT_REMOVED, args.globals.mode)
        break
      default:
        await (await import('./commands/chat')).runChat(args)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    exitWithError(message, globals.mode)
  }
}

function readPackageVersion(): string {
  if (process.versions.electron) {
    try {
      const require = createRequire(import.meta.url)
      const { app } = require('electron') as { app: { getVersion: () => string } }
      return app.getVersion()
    } catch {
      // fall through to package.json probe
    }
  }

  try {
    // out/cli/index.js → package root is ../..
    // electron out/main chunks → walk up for package.json
    const here = dirname(fileURLToPath(import.meta.url))
    const candidates = [
      join(here, '..', '..', 'package.json'),
      join(here, '..', 'package.json'),
      join(here, 'package.json'),
      ...(typeof process.resourcesPath === 'string'
        ? [
            join(process.resourcesPath, 'app.asar', 'package.json'),
            join(process.resourcesPath, 'app', 'package.json')
          ]
        : [])
    ]
    for (const pkgPath of candidates) {
      try {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as { version?: string; name?: string }
        if (pkg.version || pkg.name === 'mousse') {
          return pkg.version ?? '0.0.0'
        }
      } catch {
        // try next
      }
    }
    return '0.0.0'
  } catch {
    return '0.0.0'
  }
}
