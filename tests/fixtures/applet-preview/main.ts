import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { exitWithParent } from '../fullShellWindow.mjs'
import { runAppletPreviewHost } from '../../../src/main/applets/preview/host'

/** The production preview host, as `Mousse --applet-preview-host` runs it: a request file in, a result file out. */
runWithoutGpu({ app, BrowserWindow })
exitWithParent()
runAppletPreviewHost()
