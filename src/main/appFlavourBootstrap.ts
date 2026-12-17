// The main entry's first import: records the app flavour (src/shared/appFlavour.ts) for child processes, and for
// Mousse localstaging sets its home and app name, before the rest of the entry runs and before Electron reads the
// name. Keep it first in src/main/index.ts (tests/appFlavour.test.ts checks).
import { app } from 'electron'
import { AppFlavourRefused, applyAppFlavour } from '../shared/appFlavour'

try {
  applyAppFlavour({ env: process.env, app, appData: app.getPath('appData') })
} catch (error) {
  if (!(error instanceof AppFlavourRefused)) throw error
  process.stderr.write(`${error.message}\n`)
  process.exit(1)
}
