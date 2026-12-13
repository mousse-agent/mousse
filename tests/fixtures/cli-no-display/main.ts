// The app's own main entry, as the packaged binary runs it, for `cliNoDisplay-electron.test.ts`.
import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'

runWithoutGpu({ app, BrowserWindow })
await import('../../../src/main/index')
