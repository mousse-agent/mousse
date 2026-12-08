// @vitest-environment jsdom
/**
 * The window's view of a bot's sandbox (`useBotSandbox`): a read that started before the owner's change never puts the
 * older setting back once it answers, so the next change carries the revision the window showed last.
 */
import { afterEach, expect, it } from 'vitest'
import { setBotsClient } from '../../src/renderer/stores/botsStore'
import { useBotSandbox } from '../../src/renderer/stores/botSandboxStore'
import type { BotSandboxView } from '../../src/shared/bots/personal/sandbox'

const view = (revision: number, kind: 'blocked' | 'public'): BotSandboxView => ({
  setting: { sandbox: 'on', network: { kind }, revision }, computer: 'Desk', provider: 'Claude Code', policy: { kind: 'held', revision, network: { kind } }
})

afterEach(() => {
  setBotsClient(null)
  useBotSandbox.setState(useBotSandbox.getInitialState(), true)
})

it('a read that answers after a change keeps the change', async () => {
  let answer: (value: BotSandboxView) => void = () => {}
  const sets: unknown[] = []
  setBotsClient({
    sandbox: () => new Promise<BotSandboxView>((done) => { answer = done }),
    setSandbox: async (_botId: string, change: unknown) => { sets.push(change); return view(2, 'public') }
  } as never)
  useBotSandbox.setState({ views: { b1: view(1, 'blocked') } })
  const read = useBotSandbox.getState().load('b1')
  await useBotSandbox.getState().set('b1', { network: { kind: 'public' } }, true)
  answer(view(1, 'blocked'))
  await read
  expect(useBotSandbox.getState().views.b1!.setting).toMatchObject({ revision: 2, network: { kind: 'public' } })
  await useBotSandbox.getState().set('b1', { network: { kind: 'blocked' } }, true)
  expect(sets.at(-1)).toEqual({ network: { kind: 'blocked' }, expectedRevision: 2 })
})
