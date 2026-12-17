import { expect, it } from 'vitest'
import { parseArgs } from '../../../../src/cli/parseArgs'
import { prepareBotsCommand } from '../../../../src/cli/commands/bots'
import { validateBotsLocal } from '../../../../src/mms/bots/space/registerMethods'
import { newId } from '../../../../src/shared/net'

const space = newId('space'),
  bot = newId('bot'),
  stream = newId('stream'),
  request = newId('event'),
  digest = Buffer.alloc(32, 1).toString('base64url')
const configure = [
  'bots',
  'configure',
  space,
  bot,
  '--adapter',
  'mousse',
  '--profile-kind',
  'chat',
  '--definition-revision',
  'v1',
  '--profile-digest',
  digest,
  '--daily-budget',
  '1000',
  '--run-ceiling',
  '60',
  '--max-concurrent',
  '2',
  '--runs-per-member-hour',
  '20'
]
it('rejects substituted capabilities, unbounded data and executable or credential inputs before connecting', () => {
  for (const suffix of [
    ['--path', '/tmp'],
    ['--definition', 'code'],
    ['--qualified'],
    ['--api-key', 'secret'],
    ['--provider', 'remote'],
    ['--model', 'model'],
    ['--project-id', '/tmp/project']
  ])
    expect(() => prepareBotsCommand(parseArgs([...configure, ...suffix]))).toThrow()
  for (const args of [
    ['bots', 'grant', stream, request],
    ['bots', 'grant', stream, request, '--approve', '--deny'],
    ['bots', 'list', '--limit', '129'],
    ['bots', 'list', '--after-space', space],
    ['bots', 'stop', space, 'Display name']
  ])
    expect(() => prepareBotsCommand(parseArgs(args))).toThrow()
  const params = prepareBotsCommand(parseArgs(configure)).params
  for (const extra of [
    { qualification: true },
    { credential: 'secret' },
    { native: { definition: 'code' } },
    { projectPath: '/tmp' },
    { profileId: 'different' },
    { dailyBudgetUnits: Number.MAX_SAFE_INTEGER + 1 },
    { profileDigest: digest + '=' }
  ])
    expect(() => validateBotsLocal('bots.configure', { ...params, ...extra })).toThrow()
})
