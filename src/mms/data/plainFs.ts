import * as nodeFs from 'node:fs'
import * as nodeFsPromises from 'node:fs/promises'

/**
 * The file system as it is, for code that saves, measures or deletes other people's folders. In Electron, which the
 * service runs in, `node:fs` shows an `.asar` file as a folder with files in it. A save would then hold what is inside
 * instead of the file, and a delete fails with ENOTEMPTY: every trim of a `node_modules` with Electron in it stopped at
 * its `default_app.asar`. Electron keeps the plain functions as `original-fs`; Node itself has only those.
 */
const original = process.versions.electron ? process.getBuiltinModule('original-fs' as 'fs') : undefined

export const plainFs: typeof nodeFs = original ?? nodeFs
export const plainFsPromises: typeof nodeFsPromises = original?.promises ?? nodeFsPromises
