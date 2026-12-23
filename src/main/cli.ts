import { app } from 'electron'
import { configureWindowlessElectron, finishElectronCli, useOwnMacKeychainItem } from '../cli/electronContext'
import { guardCliProcess } from '../cli/cliProcessGuard'
import { startCliWithoutDisplay } from './linuxRendering'

// Dedicated packaged CLI entry. Unlike the desktop binary's --cli compatibility
// mode, this executable has no renderer and always starts as mousse-cli.
// A command ends quietly when its output closes, and an uncaught error never opens Electron's error dialog.
guardCliProcess((code) => app.exit(code))
// Linux with no display: start again headless before Chromium sets up X11 or Wayland and aborts.
const startFailed = startCliWithoutDisplay(app, process.platform, process.env)
// No GPU or network service process for it: set before the app is ready and before
// the CLI's own modules load.
configureWindowlessElectron(app)
useOwnMacKeychainItem(app)

const argv = process.argv.slice(1)

if (!startFailed) import('../cli/runCliMain')
  .then(({ runCliMain }) => runCliMain(argv))
  .then(() => finishElectronCli(app, process.exitCode))
  .catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`)
    finishElectronCli(app, 1)
  })
