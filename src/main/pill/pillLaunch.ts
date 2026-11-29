import { PILL_SHORTCUT_ACTIONS, type PillAction } from '../../shared/pill'

export function pillActionFromArgv(argv: readonly string[]): PillAction | undefined {
  const flag = argv.find((arg) => arg.startsWith('--pill='))
  return Object.values(PILL_SHORTCUT_ACTIONS).find((action) => flag === `--pill=${action}`)
}
