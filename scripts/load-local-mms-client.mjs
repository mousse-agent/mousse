import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Load the production client from the checkout being exercised, independently of its built CLI. */
export async function loadLocalMmsClient(projectRoot = root) {
  const { build } = await import('esbuild')
  const { outputFiles: [module] } = await build({
    stdin: {
      contents: `
        export { LocalMmsClient } from './src/mms/protocol/client'
        export { readOwnerRecord } from './src/mms/ownership/MmsOwnerLease'
        export { readRuntimeRecord } from './src/cli/mmsRuntime'
        export { PROFILES_V1_CAPABILITY } from './src/shared/profiles/types'
        export { BOTS_PERSONAL_V2_CAPABILITY } from './src/shared/bots/personal/methods'
        export { BROWSER_SETUP_CAPABILITY } from './src/shared/browser/setup'
        export { WORKFLOW_DEFINITIONS_CAPABILITY } from './src/shared/workflowPlatform'
        export { WORKFLOW_RUN_CAPABILITY } from './src/shared/workflowRunPlatform'
      `,
      resolveDir: projectRoot
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    logLevel: 'silent'
  })
  return import(`data:text/javascript;base64,${Buffer.from(module.contents).toString('base64')}`)
}
