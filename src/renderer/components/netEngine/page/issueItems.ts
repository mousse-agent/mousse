import type { EditorAskView } from '../../../../shared/bridge/editorAsk'
import { accessPresetOf, type AccessPresetFields } from '../../../../shared/net/accessPresets'
import type { BridgeNodePolicy } from '../../../../shared/net/local'
import { LOCAL_NETWORK_DENIED_DETAIL, LOCAL_NETWORK_DENIED_SUMMARY, type NetEngineEnded, type NetEngineStatus } from '../../../../shared/netEngine/local'
import { hostLabel } from '../plusRows'
import { SHARED_ACCOUNT_DETAIL, SHARED_ACCOUNT_LINE } from '../engineRows'
import { accessChoice, accessName, nameList } from './accessWords'
import { DEFAULT_ANSWER, type DeviceAsk } from './asks'
import { deviceIssues, ISSUE_ORDER, oldCopies, type DeviceIssue } from './deviceIssues'
import type { DeviceView } from './deviceView'
import type { PageApi } from './pageApi'

export interface IssueButton {
  label: string
  run: () => void
  /** The answer that lets something happen. */
  primary?: boolean
  /** A quiet way out, beside the answer. */
  quiet?: boolean
}

/** One row of "N things need you". */
export interface IssueItem {
  id: string
  /** 0: something waits for a yes (`IssueList` marks its row `data-mousse-decision`). 1: something can't work. 2: something is off, but not in the way. 3: a tidy-up. */
  order: 0 | 1 | 2 | 3
  /** The device a click opens. */
  node?: string
  title: string
  text?: string
  detail?: string
  buttons: IssueButton[]
}

export interface IssueContext {
  page: PageApi
  views: readonly DeviceView[]
  asks: readonly DeviceAsk[]
  editorAsks: readonly EditorAskView[]
  now: number
  /** The page's own reminders (`useSeenDevices`). */
  seen: {
    isKnown: (view: DeviceView) => boolean
    know: (view: DeviceView) => void
    isKept: (view: DeviceView) => boolean
    keep: (view: DeviceView) => void
  }
  open: (node: string) => void
  answer: (ask: DeviceAsk, yes: boolean) => void
  answerEditor: (ask: EditorAskView, yes: boolean) => void
  fix: (view: DeviceView) => void
}

/** Everything that needs this owner, what waits for a yes first. */
export function issueItems(context: IssueContext): IssueItem[] {
  const { page, views, asks, editorAsks, now, seen } = context
  const items: IssueItem[] = [
    ...editorAsks.map((ask): IssueItem => ({
      id: `editor-${ask.node}`,
      order: 0,
      node: ask.node,
      title: `Let ${ask.name} open this computer in its editor?`,
      text: 'That also gives it a shell here, as you.',
      buttons: [
        { label: 'Not now', run: () => context.answerEditor(ask, false) },
        { label: 'Allow', primary: true, run: () => context.answerEditor(ask, true) }
      ]
    })),
    ...asks.filter((ask) => !ask.letting).map((ask): IssueItem => ({
      id: `ask-${ask.request}`,
      order: 0,
      node: ask.node,
      title: `Let ${ask.name} use this computer?`,
      text: ask.access ? `It keeps “${accessName(levelOf(ask.access))}”.` : `It gets “${accessName(DEFAULT_ANSWER)}”.`,
      buttons: [
        { label: 'Don’t allow', run: () => context.answer(ask, false) },
        { label: 'Allow', primary: true, run: () => context.answer(ask, true) }
      ]
    })),
    ...computerItems(page, page.status, views)
  ]
  const copies = oldCopies(views, now)
  for (const view of views)
    for (const issue of deviceIssues(view, { isNew: view.fromAccount && !seen.isKnown(view), kept: seen.isKept(view), oldCopy: copies.has(view.node) }))
      items.push(deviceItem(context, view, issue))
  return items.sort((a, b) => a.order - b.order)
}

function deviceItem({ page, seen, open, fix }: IssueContext, view: DeviceView, issue: DeviceIssue): IssueItem {
  const { name, node } = view
  const remove: IssueButton = { label: 'Remove…', quiet: true, run: () => page.remove(node) }
  const row = (title: string, text: string | undefined, buttons: IssueButton[], detail?: string): IssueItem => ({
    id: `${issue.kind}-${node}`,
    order: ISSUE_ORDER[issue.kind],
    node,
    title,
    ...(text ? { text } : {}),
    ...(detail ? { detail } : {}),
    buttons
  })
  switch (issue.kind) {
    case 'fix':
      return row(fixTitle(view), view.fix!.text, [
        ...(view.fix!.action === 'remove' ? [] : [remove]),
        { label: view.fix!.button, run: () => fix(view) }
      ])
    case 'no_way':
      return row(`${name} has no way to connect`, 'Every way is off.', [{ label: 'Turn one on', run: () => open(node) }])
    case 'broken':
      return row(
        view.line.text,
        undefined,
        view.line.again ? [{ label: 'Try again', run: () => void page.act('netEngine.retry', { node }) }] : [],
        view.line.detail
      )
    case 'less': {
      const had = view.engine!.hadAccess!
      return row(`${name} can do less here than before`, lessWords(had, view.policy), [
        { label: 'OK', quiet: true, run: () => void page.act('netEngine.accessNotice.dismiss', { node }) },
        {
          label: levelOf(had) === 'custom' ? 'Give it back' : `Give back “${accessName(levelOf(had))}”`,
          run: () => void page.act('bridge.policy', { node, ...had })
        }
      ])
    }
    case 'way':
      return {
        ...row(`${issue.way} to ${name} isn’t working`, `${issue.why}. It connects another way.`, [
          { label: 'Try again', run: () => void page.act('netEngine.retry', { node }) }
        ]),
        id: `way-${node}-${issue.way}`
      }
    case 'new':
      return row(`${name} is new`, 'Your Mousse ID linked it by itself.', [remove, { label: 'That’s mine', run: () => seen.know(view) }])
    case 'old_copy':
      return row(`There are two ${name}`, 'This one hasn’t been here since the other came. It’s probably the old one.', [
        { label: 'Keep both', quiet: true, run: () => seen.keep(view) },
        { label: 'Remove the old one…', run: () => page.remove(node) }
      ])
    case 'stale':
      return row(`${name} hasn’t been here for 3 months`, 'Still need it?', [remove, { label: 'Keep', run: () => seen.keep(view) }])
  }
}

const levelOf = (access: AccessPresetFields) => accessPresetOf(access) ?? 'custom'

/** What it could do here before, and what it may now; two sets of single switches have no names to tell them apart. */
function lessWords(had: AccessPresetFields, now: BridgeNodePolicy | undefined): string {
  const before = accessName(levelOf(had))
  const after = now && accessName(accessChoice(now, false))
  return after && after !== before ? `It had “${before}”. Paired again, it has “${after}”.` : 'It was paired again with fewer rights.'
}

function fixTitle(view: DeviceView): string {
  const state = view.state
  if (state?.kind === 'update')
    return state.who === 'here'
      ? `This Mousse is too old for ${view.name}`
      : state.who === 'there'
        ? `${view.name} is too old to connect`
        : `Mousse here and on ${view.name} don’t fit together`
  if (state?.kind === 'pair_again') return state.why === 'removed_there' ? `${view.name} removed this computer` : `${view.name} needs pairing again`
  return `Pairing with ${view.name} didn’t finish`
}

/** Why a device left the list by itself. */
function endedWords(name: string, why: Exclude<NetEngineEnded['why'], 'updated'>): { title: string; text: string } {
  switch (why) {
    case 'removed_there':
      return { title: `${name} removed this computer`, text: 'Pair again if you still use it. Its settings are kept.' }
    case 'signed_out_there':
      return { title: `${name} signed out of your Mousse ID`, text: 'It comes back when it signs in again, or pair it by hand.' }
    case 'declined':
      return { title: `${name} didn’t let this computer in`, text: 'The answer there was no. Ask again if that was a mistake.' }
    case 'not_reached':
      return { title: `Couldn’t reach ${name}`, text: 'Check that it’s on, then add it again.' }
    case 'link_over':
      return { title: `Couldn’t pair with ${name}`, text: 'That link doesn’t work any more. Get a new one there.' }
  }
}

/** What this computer itself, or the other computers it can clean up, ask for. */
function computerItems(page: PageApi, status: NetEngineStatus | undefined, views: readonly DeviceView[]): IssueItem[] {
  if (!status) return []
  const items: IssueItem[] = []
  if (status.keyReplaced) {
    const again = [
      ...(status.keyReplaced.plus ? ['Sign in to Mousse ID again'] : []),
      ...(status.keyReplaced.relays ? ['add your relay again'] : []),
      'pair your other devices once more'
    ].join(', ')
    items.push({
      id: 'key-replaced',
      order: 1,
      title: 'This computer has a new network key',
      text: `${again.charAt(0).toUpperCase()}${again.slice(1)}.`,
      buttons: [{ label: 'OK', run: () => void page.act('netEngine.keyNotice.dismiss', {}) }]
    })
  }
  // The first start on the new networking: one sentence for all of them, and what to do. Pairing one again takes it off.
  const updated = (status.ended ?? []).filter(({ why }) => why === 'updated')
  if (updated.length)
    items.push({
      id: 'updated',
      order: 1,
      title: `${updated.length > 3 ? `Your ${updated.length} devices` : nameList(updated.map(({ name }) => name))} ${updated.length > 1 ? 'need' : 'needs'} pairing once more`,
      text: `This update asks for it once${status.account?.signInAgain ? ', and for one sign-in to Mousse ID' : ''}. Their settings are kept.`,
      buttons: [
        ...(views.length ? [{ label: 'Pair', quiet: true, run: page.pair }] : []),
        { label: 'OK', run: () => void page.act('netEngine.ended.dismiss', { node: updated[0]!.node }) }
      ]
    })
  // Settings → This computer says the same under Same Wi-Fi or network.
  if (status.lanAccess?.state === 'blocked')
    items.push({
      id: 'local-network',
      order: 1,
      title: LOCAL_NETWORK_DENIED_SUMMARY,
      text: LOCAL_NETWORK_DENIED_DETAIL,
      buttons: [
        { label: 'Restart service', quiet: true, run: () => void window.mousse.lanAccess.restartService() },
        { label: 'Open settings', run: () => void window.mousse.lanAccess.openLocalNetworkSettings() }
      ]
    })
  // Only once there is a device it matters to.
  if (status.enabled && status.loginStart === 'ask' && views.length)
    items.push({
      id: 'login-start',
      order: 2,
      title: 'Start Mousse when you sign in to this computer?',
      text: 'Your other devices can’t reach it while Mousse is closed.',
      buttons: [
        { label: 'Not now', run: () => void page.act('netEngine.loginStart', { start: false }) },
        { label: 'Start it', primary: true, run: () => void page.act('netEngine.loginStart', { start: true }) }
      ]
    })
  if (status.sharedAccount) items.push({ id: 'shared-account', order: 2, title: SHARED_ACCOUNT_LINE, detail: SHARED_ACCOUNT_DETAIL, buttons: [] })
  const shown = new Set(views.flatMap((view) => [view.node, ...view.others]))
  for (const conflict of status.computerConflicts ?? [])
    if (!shown.has(conflict.refused))
      items.push({ id: `conflict-${conflict.refused}`, order: 1, title: `Two computers say they are ${conflict.name}`, buttons: [] })
  for (const { node, name, why } of status.ended ?? [])
    if (why !== 'updated') items.push({
      id: `ended-${node}`,
      order: 2,
      ...endedWords(name, why),
      buttons: [
        // Without a device, Add a device is already open under this.
        ...(views.length ? [{ label: why === 'removed_there' || why === 'signed_out_there' ? 'Pair again' : 'Try again', quiet: true, run: page.pair }] : []),
        { label: 'OK', run: () => void page.act('netEngine.ended.dismiss', { node }) }
      ]
    })
  for (const ask of status.removalAsks ?? []) {
    const answer = (yes: boolean) =>
      void page.act('netEngine.removeEverywhere.answer', { identity: ask.identity, host: ask.host, grant: ask.grant, yes })
    items.push({
      id: `removal-${ask.host}-${ask.grant}`,
      order: 2,
      title: `${ask.name} is still on ${hostLabel(ask)}`,
      text: 'You removed it here. Remove it there too?',
      buttons: [
        { label: 'Keep', quiet: true, run: () => answer(false) },
        { label: 'Remove', run: () => answer(true) }
      ]
    })
  }
  return items
}
