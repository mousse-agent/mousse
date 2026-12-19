import { parseArgs } from 'node:util'

/** The runner's arguments, apart from the runner so tests read them without loading it. */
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
