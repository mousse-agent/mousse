import { Fragment, useCallback, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import {
  Activity, Automations, Bell, BookOpen, BrainMemory, BrowserTab, ChevronLeft, ChevronRight, CircleGauge, Clock, Coins, Cpu, ExternalLink, FileText, Folder,
  FolderSearch, GitPullRequest, Globe, Laptop, Lock, MessagesSquare, Monitor, Palette, Pause, Pencil, Play, Plug, Search, ShieldCheck, Sparkles, Terminal, Trash2, X, Zap
} from '../../lib/icons'
import type { BotContextSummary, BotDetail, BotPermissionItem, BotReminderItem, BotRunItem, BotSummary, BotTurnUsageSummary } from '../../../shared/bots/personal/chat'
import { summaryPresence } from '../../../shared/bots/personal/presence'
import { moreText } from './botChatShape'
import type { BotModelPick } from '../../../shared/bots/personal/definition'
import { BOT_FULL_TRUST_PERMISSION } from '../../../shared/bots/personal/manifest'
import type { BotComputerChoice, BotShownRows, BotsPersonalV2Result } from '../../../shared/bots/personal/methods'
import { botFaceState, botsClient, useBotsStore } from '../../stores/botsStore'
import { botSetupBlock } from './botSetup'
import { Switch } from '../settings/SettingsRow'
import { RemoveButton } from '../settings/IconButtons'
import { useAppStore } from '../../stores/appStore'
import { errorText } from '../../services/personalBotsClient'
import { BotComputerSelect, BotModelRows } from './BotRunsOn'
import { BotFace } from './face/BotFace'
import { BotDeviceRows, useBotDevices } from './BotDevices'
import { BotOffersRow } from './BotOffers'
import { memorySplitText } from './BotMemoryDialog'
import { BotSystemInstructions } from './BotSystemInstructions'
import { BotSandboxRow, FULL_COMMANDS_ROW } from './BotSandboxSettings'
import { BotPrompt } from './BotPrompt'
import { promptCacheState, shortDuration, useMinuteClock } from '../../lib/promptCache'
import { centerWithin } from '../../lib/shellScroll'
import { useOwnerModels } from './botOwnerModels'
import type { ExtensionManifest, ExtensionSummary } from '../../../shared/extensions/types'
import { extensionErrorText, useExtensionsStore } from '../../stores/extensionsStore'
import { Puzzle } from '../extensions/extensionIcons'
import { statusLabel } from '../extensions/extensionUi'
import '../../styles/settings.css'
import '../extensions/extensionPanels.css'

type Icon = ComponentType<{ size?: number; strokeWidth?: number; className?: string; 'aria-hidden'?: boolean }>

/** About's Runs on section, which a bot's Pick a model scrolls to. */
export const RUNS_ON_ID = 'bot-about-runs-on'

/** "Mon 09:00" for a run's next time; today's runs show the time alone. */
export function nextRunText(at: string, now = new Date()): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return date.toDateString() === now.toDateString() ? time : `${date.toLocaleDateString([], { weekday: 'short' })} ${time}`
}

/** A reminder's line in About → Runs: "Reminds: 18:42", "Starts: …", a wake's "Follows up: 18:42" or "Follows up when acme/app#12 merges". */
export function reminderWhenLine(reminder: BotReminderItem, now = new Date()): string {
  if (reminder.wake) return `Follows up ${reminder.wake}`
  return `${reminder.work ? 'Starts' : reminder.wake === '' ? 'Follows up' : 'Reminds'}: ${reminderWhenText(reminder.dueAt, now)}`
}

/** When a reminder fires: like a run's next time within the week, else "14 Nov 09:00". */
export function reminderWhenText(at: string, now = new Date()): string {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return ''
  if (date.getTime() - now.getTime() < 6 * 24 * 60 * 60_000) return nextRunText(at, now)
  return `${date.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

/** A token count as About shows it: `850`, `12k`, `1.2M`. */
function tokensText(tokens: number): string {
  if (tokens < 1000) return String(Math.round(tokens))
  if (tokens < 1_000_000) return `${tokens < 10_000 ? (tokens / 1000).toFixed(1).replace(/\.0$/, '') : Math.round(tokens / 1000)}k`
  return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
}

/** What a chat turn costs, as one quiet line: input a turn and the share read from the cache; the rest in its tooltip. */
export function usageLine(usage: BotTurnUsageSummary): { text: string; title: string } {
  return {
    text: `${tokensText(usage.inputPerTurn)} tokens a turn · ${Math.round(usage.cachedShare * 100)}% from cache`,
    title: `Chat turns in the last 7 days: ${usage.turns}. Input a turn includes cache reads and writes; output a turn: ${tokensText(usage.outputPerTurn)}.`
  }
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

/** "every weekday · 09:00" → "Every weekday at 09:00". */
function scheduleText(label: string): string {
  return capital(label.replace(' · ', ' at '))
}

/** "4m ago", "2h ago", "yesterday", "6d ago". */
function agoText(at: string, now: number): string {
  const ms = now - Date.parse(at)
  if (!Number.isFinite(ms)) return ''
  if (ms < 60_000) return 'just now'
  if (ms >= 24 * 3_600_000 && ms < 48 * 3_600_000) return 'yesterday'
  return `${shortDuration(ms).split(' ')[0]} ago`
}

/**
 * A permission's own glyph, from what it gives: files, the web, commands, threads, an MCP server's tools, a limit. The
 * shield stays only for what has no closer picture.
 */
export function permissionIcon(item: Pick<BotPermissionItem, 'title'>): Icon {
  const title = item.title.toLowerCase()
  if (/github|pull request/.test(title)) return GitPullRequest
  if (/^use your .+ tools|^use .+'s new tools|mcp servers/.test(title)) return Plug
  if (/search the web/.test(title)) return Search
  if (/web pages/.test(title)) return Globe
  if (/browser/.test(title)) return BrowserTab
  if (/the computer/.test(title)) return Monitor
  if (/run commands/.test(title)) return Terminal
  if (/threads/.test(title)) return MessagesSquare
  if (/search in files|look through folders/.test(title)) return FolderSearch
  if (/edit files|create files/.test(title)) return Pencil
  if (/files|folder/.test(title)) return title.includes('folder') ? Folder : FileText
  if (/memory/.test(title)) return BrainMemory
  if (/spend/.test(title)) return Coins
  if (/steps|per run|keep working|each run/.test(title)) return Activity
  if (/schedule|automation/.test(title)) return Clock
  if (/secret/.test(title)) return Lock
  if (/quick action/.test(title)) return Zap
  if (/looks/.test(title)) return Palette
  if (/profiler/.test(title)) return CircleGauge
  if (/skill/.test(title)) return Sparkles
  if (/model|thinks/.test(title)) return Cpu
  return ShieldCheck
}

// ---------------------------------------------------------------------------------------------------------------
// Pages: what the panel's list opens, in the panel's place, with a way back.

type PageId = 'context' | 'prompt' | 'permissions' | 'devices' | 'automations' | 'reminders'
const PAGE_TITLES: Record<PageId, string> = {
  context: 'Context and cache', prompt: 'Instructions', permissions: 'Can use', devices: 'Devices', automations: 'Automations', reminders: 'Reminders'
}

// ---------------------------------------------------------------------------------------------------------------
// Can use → Extensions: each installed extension is one row whose switch connects it to this bot (`BotManifest.extensions`).

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`

/** What an extension bundles, in one quiet line: "2 skills · 1 MCP server · Side panel". */
export function extensionBundleText(manifest: ExtensionManifest): string {
  const contributes = manifest.contributes ?? {}
  const parts: string[] = []
  if (contributes.skills?.length) parts.push(plural(contributes.skills.length, 'skill', 'skills'))
  if (contributes.mcpServers?.length) parts.push(plural(contributes.mcpServers.length, 'MCP server', 'MCP servers'))
  if (contributes.sidePanels?.length) parts.push(contributes.sidePanels.length === 1 ? 'Side panel' : plural(contributes.sidePanels.length, 'side panel', 'side panels'))
  return parts.join(' · ')
}

/** The bundled parts by name, for a connected extension's disclosure. */
function extensionParts(manifest: ExtensionManifest): string[] {
  const contributes = manifest.contributes ?? {}
  const named = (list: Array<{ id: string; name?: string; title?: string }> | undefined, kind: string) =>
    (list ?? []).map((item) => `${kind} · ${item.title ?? item.name ?? item.id}`)
  return [...named(contributes.skills, 'Skill'), ...named(contributes.mcpServers, 'MCP server'), ...named(contributes.sidePanels, 'Side panel')]
}

function BotExtensionRow({ botId, summary }: { botId: string; summary: ExtensionSummary }) {
  const { record } = summary
  const stored = summary.connectedBotIds.includes(botId)
  // The switch moves at once; the list read after the change confirms it (or puts it back on failure).
  const [pending, setPending] = useState<boolean | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [expanded, setExpanded] = useState(false)
  useEffect(() => { setPending(null) }, [stored])
  const connected = pending ?? stored
  const bundle = extensionBundleText(record.manifest)
  const parts = extensionParts(record.manifest)
  const status = statusLabel(record.status) ?? (record.status === 'disabled' ? { text: 'Off', tone: 'warn' as const } : null)
  const toggle = (next: boolean) => {
    setPending(next)
    setError(null)
    const store = useExtensionsStore.getState()
    void store.setConnection({ extensionId: record.extensionId, kind: 'bot', botId, connected: next })
      .then(() => store.refresh())
      .catch((cause: unknown) => { setPending(null); setError(extensionErrorText(cause)) })
  }
  const desc = connected && parts.length
    ? <button type="button" className="bot-about-extension-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {bundle || 'Contents'}<ChevronRight size={12} aria-hidden />
    </button>
    : bundle || undefined
  return <>
    <Row icon={Puzzle} title={record.manifest.name} className={`bot-about-extension${connected ? '' : ' is-off'}`} testId={`bot-extension-${record.extensionId}`}
      {...(desc ? { desc } : {})}
      {...(error ? { status: { text: error, tone: 'bad' as const } } : status ? { status: { text: status.text, tone: status.tone === 'bad' ? 'bad' as const : 'warn' as const } } : {})}>
      <Switch label={`Connect ${record.manifest.name}`} checked={connected} onChange={toggle} />
    </Row>
    {connected && expanded && parts.length > 0 && <ul className="bot-about-extension-parts" aria-label={`${record.manifest.name} contents`}>
      {parts.map((part) => <li key={part}>{part}</li>)}
    </ul>}
  </>
}

/** The installed extensions, each connectable to this bot; nothing while none is installed. */
function BotExtensions({ botId }: { botId: string }) {
  const installed = useExtensionsStore((s) => s.installed)
  if (installed.length === 0) return null
  return <>
    <p className="bot-about-subhead">Extensions</p>
    <div className="bot-about-rows">
      {installed.map((summary) => <BotExtensionRow key={summary.record.extensionId} botId={botId} summary={summary} />)}
    </div>
  </>
}

/** One line of the panel's list, as Settings lists its pages: a tile in its own hue, its name, and what is in it now. */
function NavRow({ icon: Glyph, hue, title, summary, testId, page, onOpen }: { icon: Icon; hue: number; title: string; summary?: ReactNode; testId?: string; page?: PageId; onOpen: () => void }) {
  return <button type="button" className="bot-about-nav-row" data-testid={testId} data-about-page={page} {...(page ? {} : { 'aria-haspopup': 'dialog' as const })} onClick={onOpen}>
    <span className="settings-nav-item-icon" data-hue={hue}><Glyph size={13} strokeWidth={1.8} aria-hidden /></span>
    <span className="bot-about-nav-title">{title}</span>
    {summary ? <span className="bot-about-nav-summary">{summary}</span> : null}
    <ChevronRight size={14} aria-hidden className="bot-about-nav-chevron" />
  </button>
}

/** A page of the panel: Back beside its title, and at most one action for the whole page. */
function AboutPage({ id, action, onBack, children }: { id: PageId; action?: ReactNode; onBack: () => void; children: ReactNode }) {
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  return <section className="bot-about-page from-right" aria-labelledby={`bot-about-${id}`}>
    <header className="bot-about-page-head">
      <button ref={back} type="button" className="settings-icon-btn" aria-label="Back" title="Back" onClick={onBack}><ChevronLeft size={15} aria-hidden /></button>
      <h2 id={`bot-about-${id}`}>{PAGE_TITLES[id]}</h2>
      {action}
    </header>
    <div className="bot-about-scroll">{children}</div>
  </section>
}

/** A row of a page, in Settings' row anatomy: an identifying glyph, title and line, then its controls. */
function Row({ icon: Glyph, title, desc, status, children, className, titleTip, testId }: {
  icon?: Icon
  title: ReactNode
  desc?: ReactNode
  status?: { text: string; tone: 'ok' | 'warn' | 'bad' | 'quiet' }
  children?: ReactNode
  className?: string
  titleTip?: string
  testId?: string
}) {
  return <div className={`settings-item bot-about-item${className ? ` ${className}` : ''}`} data-testid={testId}>
    {Glyph ? <div className="settings-item-lead" aria-hidden="true"><Glyph size={16} strokeWidth={1.6} /></div> : null}
    <div className="settings-item-text">
      <span className="settings-item-title" title={titleTip}>
        {title}
        {status ? <span className={`bot-about-status is-${status.tone}`}>{status.text}</span> : null}
      </span>
      {desc ? <span className="settings-item-desc">{desc}</span> : null}
    </div>
    {children ? <div className="settings-item-control">{children}</div> : null}
  </div>
}

// ---------------------------------------------------------------------------------------------------------------
// Model: read once for the panel, and again when the bot's last message or error changes.

function useRunsOn(botId: string, refresh: string) {
  const [choices, setChoices] = useState<BotsPersonalV2Result<'bots.model.get'> | null>(null)
  const [error, setError] = useState<string | null>(null)
  const client = botsClient()
  // Saves in flight: a read that answers meanwhile is older than what the owner sees.
  const saving = useRef(0)
  const read = useCallback(() => {
    let live = true
    client.model(botId).then((next) => { if (live && !saving.current) setChoices(next) }, (cause) => { if (live) setError(errorText(cause)) })
    return () => { live = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId])
  useEffect(read, [read, refresh])
  // A pick in the header's model menu reads the rows into the store: Runs on shows them too.
  const shared = useBotsStore((state) => state.modelInfo[botId])
  useEffect(() => { if (shared && !saving.current) setChoices(shared) }, [shared])
  const save = async (rows: Partial<BotShownRows>) => {
    if (!choices) return
    const before = choices
    setError(null)
    setChoices({ ...choices, slots: { ...choices.slots, ...rows } })
    saving.current += 1
    try {
      await client.setSlots(botId, rows)
    } catch (cause) {
      setChoices(before)
      setError(errorText(cause))
    } finally {
      saving.current -= 1
    }
    read()
    // The header's model button shows the same rows.
    void useBotsStore.getState().loadModelInfo(botId)
  }
  const saveImage = async (image: BotModelPick | null) => {
    if (!choices) return
    const before = choices
    setError(null)
    setChoices({ ...choices, image })
    saving.current += 1
    try {
      await client.setImage(botId, image)
    } catch (cause) {
      setChoices(before)
      setError(errorText(cause))
    } finally {
      saving.current -= 1
    }
    read()
  }
  return { choices, error, save, saveImage }
}

type RunsOnState = ReturnType<typeof useRunsOn>

function RunsOn({ bot, state }: { bot: BotSummary; state: RunsOnState }) {
  const { choices, error } = state
  const allComputers = useBotsStore((s) => s.allComputers)
  const remoteComputers = useBotsStore((s) => s.remoteComputers)
  // A bot of another computer: its models are read again when that computer's change (they reach `choices` through
  // the store, as a pick in the header's model menu does).
  useOwnerModels(bot)
  if (!choices) return error ? <p className="bot-about-empty" role="alert">{error}</p> : null
  const name = bot.name
  const blocked = botSetupBlock(bot)
  // Build computer list: for a remote bot, RemoteBots strips other computers from bots.model.get, so combine with
  // the viewing computer's known computers. Single-computer setups have <= 1 entry and hide the row completely.
  const computerChoices: { computer: string; computers: BotComputerChoice[] } = bot.lives
    ? {
        computer: bot.lives.node,
        computers: [
          { id: bot.lives.node, name: bot.lives.name },
          { id: 'this_computer', name: 'This computer' },
          ...(allComputers.length
            ? allComputers
            : remoteComputers.map((c): BotComputerChoice => ({
                id: c.node,
                name: c.name,
                ...(c.offline ? { offline: true, unavailable: `${c.name} is offline.` } : {})
              }))
          ).filter((c) => c.id !== bot.lives!.node)
        ]
      }
    : { computer: choices.computer, computers: choices.computers }
  return <>
      <div id={RUNS_ON_ID} className="bot-about-models">
        <BotModelRows
          quiet
          name={name}
          providers={choices.providers}
          unavailableProviders={choices.unavailableProviders}
          slots={choices.slots}
          {...(bot.lives ? { offeredBy: bot.lives.node } : {})}
          {...(choices.named ? { named: choices.named } : {})}
          {...(choices.imageProviders ? {
            image: {
              providers: choices.imageProviders,
              pick: choices.image ?? null,
              ...(choices.imagesMissing ? { missing: choices.imagesMissing } : {}),
              onPick: (image) => void state.saveImage(image)
            }
          } : {})}
          onPick={(row, picked) => void state.save({ [row]: picked })}
        />
      </div>
    {computerChoices.computers.length > 1 ? (
      <div className="bot-about-line" data-testid="bot-about-computer">
        <span>Computer</span>
        <BotComputerSelect
          quiet
          ariaLabel={`${name}'s computer`}
          title={blocked ?? `Move ${name} to another computer`}
          choices={computerChoices}
          disabled={Boolean(blocked)}
          onChange={(targetNode) => useBotsStore.setState({ dialog: { kind: 'transfer', botId: bot.id, targetNode }, error: null })}
        />
      </div>
    ) : null}
    {error ? <p className="bot-about-empty" role="alert">{error}</p> : null}
  </>
}

// ---------------------------------------------------------------------------------------------------------------
// Context and cache.

interface CacheWords { text: string; tone: 'ok' | 'warn' | 'quiet'; line: string }

/** How full the chat's context is, and how the last turn's input split, as shares scaled to the bar. */
interface BotContextView {
  percent: number
  used: number
  window: number
  parts: Array<{ label: string; color: string; share: number; tokens: number }>
}

/** The context bar and legend from what the latest chat turn measured; null without a token count or a window. */
function botContextView(context: BotContextSummary | undefined): BotContextView | null {
  if (!context?.used || !context.window) return null
  const { cacheRead, cacheWrite, fresh } = context.turn
  const input = cacheRead + cacheWrite + fresh
  const parts = [
    { label: 'Read from cache', color: 'var(--success)', tokens: cacheRead },
    { label: 'Written to cache', color: 'var(--warning)', tokens: cacheWrite },
    { label: 'Sent fresh', color: 'var(--accent)', tokens: fresh }
  ].filter((part) => part.tokens > 0).map((part) => ({ ...part, share: input > 0 ? part.tokens / input : 0 }))
  return { percent: Math.min(100, Math.round((context.used / context.window) * 100)), used: context.used, window: context.window, parts }
}

/** The prompt cache in words, for the header and the Context section: warm with time left, expired, or idle. */
function cacheWords(context: BotContextSummary | undefined, now: number): CacheWords | null {
  if (!context) return null
  const state = promptCacheState({ lastRequestAt: context.lastRequestAt, ...(context.cacheTtlMs ? { ttlMs: context.cacheTtlMs } : {}) }, now)
  const size = context.used ? `${tokensText(context.used)} ` : ''
  if (state.kind === 'warm') return { text: `Warm, ${shortDuration(state.leftMs, 'up')} left`, tone: 'ok', line: `Next message reads ${size}from cache.` }
  if (state.kind === 'expired') return { text: `Expired ${shortDuration(state.agoMs)} ago`, tone: 'warn', line: `Next message sends ${size ? `all ${size}` : 'everything '}again.` }
  return { text: `Idle ${shortDuration(state.idleMs)}`, tone: 'quiet', line: 'The provider gives no cache lifetime.' }
}

function ContextPage({ view, usage, cache }: { view: BotContextView | null; usage: BotTurnUsageSummary | undefined; cache: CacheWords | null }) {
  return <div className="bot-about-rows">
    {view ? <div className="bot-about-context" data-testid="bot-about-context">
      <div className="bot-about-context-top">
        <span className="bot-about-context-share">{view.percent}%</span>
        <span className="bot-about-context-of">{tokensText(view.used)} of {tokensText(view.window)} tokens</span>
      </div>
      <div className="context-usage-bar" role="img" aria-label={`Context ${view.percent}% full`}>
        {view.parts.map((part) => <div key={part.label} className="context-usage-bar-segment"
          style={{ width: `${part.share * (view.used / view.window) * 100}%`, backgroundColor: part.color }} />)}
      </div>
      {view.parts.length ? <ul className="context-usage-breakdown bot-about-breakdown" aria-label="Last turn's input">
        {view.parts.map((part) => <li key={part.label} className="context-usage-item" title={`${tokensText(part.tokens)} tokens over the last turn`}>
          <span className="context-usage-swatch" style={{ backgroundColor: part.color }} />
          <span className="context-usage-item-label">{part.label}</span>
          <span className="context-usage-item-value">{Math.round(part.share * 100)}%</span>
        </li>)}
      </ul> : null}
    </div> : null}
    {cache ? <Row title="Prompt cache" desc={cache.line}><span className={`bot-about-value is-${cache.tone}`}>{cache.text}</span></Row> : null}
    {usage ? <Row testId="bot-about-usage" title="Last 7 days" desc={`${usage.turns} turns · ${tokensText(usage.inputPerTurn)} in, ${tokensText(usage.outputPerTurn)} out a turn`} titleTip={usageLine(usage).title}>
      <span className="bot-about-value">{Math.round(usage.cachedShare * 100)}% cached</span>
    </Row> : null}
  </div>
}

// ---------------------------------------------------------------------------------------------------------------

/**
 * What the bot remembers, as one row: how many entries every turn carries, the owner's wishes and its own notes. It
 * opens the Memory dialog. Read again whenever the bot's detail reloads (after each of its turns), so an entry it just
 * saved is counted.
 */
function Memory({ botId, detail }: { botId: string; detail: unknown }) {
  const entries = useBotsStore((s) => s.memory[botId])
  const error = useBotsStore((s) => s.memoryError[botId])
  useEffect(() => { void useBotsStore.getState().loadMemory(botId) }, [botId, detail])
  return <NavRow icon={BrainMemory} hue={6} title="Memory" testId="bot-about-memory" summary={entries ? memorySplitText(entries) : error ?? undefined}
    onOpen={() => useBotsStore.getState().openMemory(botId)} />
}

/** What the bot does now, in words: its presence line ("+2 more" when more runs), or free since its last message. */
function doingText(bot: BotSummary, now: number): string {
  const { state, line, more } = summaryPresence(bot)
  if (line) return capital(state === 'working' && more ? `${line} ${moreText(more)}` : line)
  return bot.last ? `Free · last message ${agoText(bot.last.at, now)}` : 'Free'
}

/** What "Allow everything" gives and what still holds, for its tooltip. */
const FULL_TRUST_TIP = 'Every tool and permission a bot can be given, without asking. What you switch off here, Settings and Labs still apply, and tools that ask first still ask.'

/** The permission row the Sandbox row goes under: Run commands. */
const COMMANDS_ROW = /^run commands$/i

function permissionsSummary(detail: BotDetail | undefined): string | undefined {
  if (!detail) return undefined
  const off = detail.permissions.filter((item) => item.enabled === false || (item.mark && !item.asksFirst) || item.gone).length
  const on = detail.permissions.length - off
  if (!detail.permissions.length) return 'Asks when it needs something'
  return off ? `${on} on · ${off} off` : `${on} on`
}

function automationsSummary(runs: BotRunItem[]): string {
  if (!runs.length) return 'None'
  const next = runs.filter((run) => run.nextAt && !run.paused).map((run) => run.nextAt!).sort()[0]
  return next ? `${runs.length} · next ${nextRunText(next)}` : `${runs.length} · paused`
}

/**
 * About this bot (bot-ui §4.8), in Settings' language: a list that fits the panel, of what the bot does now (with Pause
 * and Delete), how full its context is, the model it runs on, and one line for each page with what is in it; then the
 * pages, each in the list's place with a way back: context and cache, instructions, what it can use, which devices see
 * it, its automations and its reminders. Memory opens its dialog. In the side panel (`inPanel`, its Agent settings view)
 * the panel's strip closes it and the panel sets its width; on its own it has a Close.
 */
export function BotAboutPanel({ bot, inPanel = false }: { bot: BotSummary; inPanel?: boolean }) {
  // A bot of another computer this one can't set up (Use there, or that computer away) is read, not changed.
  const blocked = botSetupBlock(bot)
  return blocked ? <BotAboutRead bot={bot} why={blocked} /> : <BotAboutFull bot={bot} inPanel={inPanel} />
}

/**
 * About a bot of another computer that can't be set up from here: who it is, what it does now, and its instructions (what
 * it was made to do), from what its computer lists, with why nothing can be changed. It reads nothing more from there.
 */
function BotAboutRead({ bot, why }: { bot: BotSummary; why: string }) {
  const happy = useBotsStore((s) => s.happy[bot.id])
  const now = useMinuteClock(true)
  // Pick a model asked for its model rows: here there are none to show, only why.
  useEffect(() => { if (useBotsStore.getState().aboutFocus) useBotsStore.setState({ aboutFocus: null }) }, [])
  return <aside className="bot-about settings-scope is-in-panel" aria-label={`About ${bot.name}`}>
    <div className="bot-about-scroll">
      <header className="bot-about-head">
        <BotFace look={bot.look} state={botFaceState(bot, happy)} away={Boolean(bot.lives?.offline)} size={52} view="full" />
        <div className="bot-about-id">
          <h2 title={bot.name}>{bot.name}</h2>
          <p className="bot-about-doing" title={doingText(bot, now)}>{doingText(bot, now)}</p>
        </div>
      </header>
      {bot.description.trim() ? <section className="bot-about-read" aria-label="Instructions">
        <h3>Instructions</h3>
        <p className="bot-about-description">{bot.description.trim()}</p>
      </section> : null}
      <p className="bot-about-empty bot-about-why">{why}</p>
    </div>
  </aside>
}

function BotAboutFull({ bot, inPanel }: { bot: BotSummary; inPanel: boolean }) {
  const detail = useBotsStore((s) => s.details[bot.id])
  const happy = useBotsStore((s) => s.happy[bot.id])
  useEffect(() => { void useBotsStore.getState().loadDetail(bot.id) }, [bot.id])
  const store = useBotsStore.getState
  const paused = bot.state === 'paused'
  // The open page, of this bot alone: another bot's panel opens on its list.
  const [at, setAt] = useState<{ bot: string; page: PageId | null; from?: PageId }>({ bot: bot.id, page: null })
  const { page, from } = at.bot === bot.id ? at : { page: null, from: undefined }
  const open = (next: PageId) => setAt({ bot: bot.id, page: next })
  const back = () => setAt((now) => ({ bot: bot.id, page: null, ...(now.page ? { from: now.page } : {}) }))
  const scroller = useRef<HTMLDivElement>(null)
  // Back from a page, the keyboard is where it left the list.
  useEffect(() => { if (from) scroller.current?.querySelector<HTMLElement>(`[data-about-page="${from}"]`)?.focus({ preventScroll: true }) }, [from])
  // Pick a model shows the list, then brings the model rows to the middle of it; only the panel scrolls
  // (scrollIntoView also moved every box around it, the app's own included).
  const focus = useBotsStore((s) => s.aboutFocus)
  useEffect(() => {
    if (focus !== 'runs-on') return
    if (page) { setAt({ bot: bot.id, page: null }); return }
    const frame = window.requestAnimationFrame(() => {
      const target = document.getElementById(RUNS_ON_ID)
      if (target && scroller.current?.contains(target)) centerWithin(scroller.current, target)
      useBotsStore.setState({ aboutFocus: null })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [focus, page, bot.id])
  const runsOn = useRunsOn(bot.id, `${bot.last?.at ?? ''}|${bot.error?.text ?? ''}`)
  const devices = useBotDevices(bot)
  const context = detail?.context
  const now = useMinuteClock(true, context?.lastRequestAt)
  const cache = cacheWords(context, now)
  const view = botContextView(context)
  const runs = detail?.runs ?? []
  const reminders = detail?.reminders ?? []

  const shell = (children: ReactNode) =>
    // What the bot may use is changed here: while the panel is open a theme's CSS is off
    // (its colors stay), so it cannot relabel them.
    <aside className={`bot-about settings-scope${inPanel ? ' is-in-panel' : ''}`} data-mousse-guarded="" aria-label={`About ${bot.name}`}>{children}</aside>

  // A page whose last item went away (the only reminder, cancelled) gives way to the list.
  const shown = page === 'reminders' && !reminders.length ? null : page === 'devices' && !devices ? null : page
  if (shown) return shell(<AboutPage key={shown} id={shown} onBack={back}
    action={shown === 'devices' && devices && devices.rows.some((row) => row.level === 'full')
      ? <button type="button" className="bot-about-page-action" disabled={devices.busy} onClick={() => devices.setAll(!devices.allOn)}>{devices.allOn ? 'All off' : 'All on'}</button>
      : undefined}>
    {shown === 'context' ? <ContextPage view={view} usage={detail?.usage} cache={cache} /> : null}
    {shown === 'prompt' ? <><BotPrompt bot={bot} /><BotSystemInstructions bot={bot} /></> : null}
    {shown === 'permissions' ? <PermissionsPage bot={bot} detail={detail} /> : null}
    {shown === 'devices' && devices ? <>
      <BotDeviceRows name={bot.name} state={devices} />
      {!bot.lives && <BotOffersRow botId={bot.id} name={bot.name} offers={detail?.offers} />}
    </> : null}
    {shown === 'automations' ? <AutomationsPage bot={bot} runs={detail ? runs : undefined} now={now} /> : null}
    {shown === 'reminders' ? <div className="bot-about-rows">
      {reminders.map((reminder) => <Row key={reminder.id} icon={reminder.wake !== undefined ? Clock : Bell} title={<span className="bot-about-clamp">{reminder.text}</span>} titleTip={reminder.text}
        desc={<span title={reminder.wake ? `Gives up: ${reminderWhenText(reminder.dueAt)}` : undefined}>{reminderWhenLine(reminder)}</span>}>
        <RemoveButton label={`Cancel reminder: ${reminder.text}`} onRemove={() => void store().cancelReminder(bot.id, reminder.id)} />
      </Row>)}
    </div> : null}
  </AboutPage>)

  return shell(<div className={`bot-about-scroll${from ? ' from-left' : ''}`} ref={scroller}>
    <header className="bot-about-head">
      <BotFace look={bot.look} state={botFaceState(bot, happy)} size={52} view="full" />
      <div className="bot-about-id">
        <h2 title={bot.name}>{bot.name}</h2>
        <p className="bot-about-doing" title={doingText(bot, now)}>{doingText(bot, now)}</p>
      </div>
      <div className="bot-about-actions">
        <button type="button" className="settings-icon-btn" aria-label={paused ? 'Resume' : 'Pause'} title={paused ? 'Resume' : 'Pause'} onClick={() => void (paused ? store().resume(bot.id) : store().pause(bot.id))}>
          {paused ? <Play size={15} aria-hidden /> : <Pause size={15} aria-hidden />}
        </button>
        {/* A built-in bot (Mousse) cannot be deleted: the daemon refuses it. */}
        {bot.builtIn ? null : <button type="button" className="settings-icon-btn danger" aria-label="Delete bot" title="Delete bot" onClick={() => useBotsStore.setState({ dialog: { kind: 'delete', botId: bot.id }, error: null })}>
          <Trash2 size={15} aria-hidden />
        </button>}
        {inPanel ? null : <button type="button" className="settings-icon-btn" aria-label="Close About" title="Close" onClick={() => useBotsStore.setState({ aboutOpen: false })}><X size={15} aria-hidden /></button>}
      </div>
    </header>

    {view || cache ? <button type="button" className="bot-about-meter" data-about-page="context" title="Context and cache" onClick={() => open('context')}>
      <span className="bot-about-meter-line">
        <span>{view ? <><b>{view.percent}%</b> of {tokensText(view.window)} context</> : 'Context and cache'}</span>
        {cache ? <span className="bot-about-meter-cache">Cache <span className={`is-${cache.tone}`}>{cache.text.toLowerCase()}</span></span> : null}
      </span>
      {view ? <span className="bot-about-meter-bar" role="img" aria-label={`Context ${view.percent}% full`}><span style={{ width: `${view.percent}%` }} /></span> : null}
    </button> : null}

    <section className="bot-about-group" aria-labelledby="bot-about-model">
      <h3 id="bot-about-model">Model</h3>
      <RunsOn bot={bot} state={runsOn} />
    </section>

    <nav className="bot-about-group bot-about-nav" aria-label={`${bot.name}'s settings`}>
      <NavRow icon={BookOpen} hue={5} title={PAGE_TITLES.prompt} page="prompt" onOpen={() => open('prompt')} summary={bot.promptEdited || bot.systemEdited ? 'Edited' : undefined} />
      <NavRow icon={ShieldCheck} hue={3} title={PAGE_TITLES.permissions} page="permissions" onOpen={() => open('permissions')} summary={detail?.fullTrust ? 'Everything' : permissionsSummary(detail)} />
      {devices ? <NavRow icon={Laptop} hue={2} title={PAGE_TITLES.devices} page="devices" onOpen={() => open('devices')} summary={devices.summary} /> : null}
      <NavRow icon={Automations} hue={1} title={PAGE_TITLES.automations} page="automations" onOpen={() => open('automations')} summary={detail ? automationsSummary(runs) : undefined} />
      {reminders.length ? <NavRow icon={Bell} hue={4} title={PAGE_TITLES.reminders} page="reminders" onOpen={() => open('reminders')} summary={`${reminders.length} · next ${reminderWhenText(reminders[0]!.dueAt)}`} /> : null}
      <Memory botId={bot.id} detail={detail} />
    </nav>
  </div>)
}

/** What the bot may use: Allow everything, each permission with its switch, the sandbox under Run commands, then its extensions. */
function PermissionsPage({ bot, detail }: { bot: BotSummary; detail: BotDetail | undefined }) {
  const store = useBotsStore.getState
  if (!detail) return null
  const permissions = detail.permissions.filter((item) => !FULL_COMMANDS_ROW.test(item.title))
  // The Sandbox row, under Run commands (at the end without one); its dialog holds Approvals, Full commands' switch.
  const commandsAt = permissions.reduce((at, item, index) => (COMMANDS_ROW.test(item.title) ? index : at), -1)
  const sandbox = <BotSandboxRow bot={bot} open refresh={detail} detail={detail} />
  return <>
    {detail.permissions.length || detail.fullTrust !== undefined ? null : <p className="bot-about-empty">Nothing yet. It asks in the chat the first time it needs something.</p>}
    <div className="bot-about-rows">
      {/* Allow everything: on asks first in a dialog, as any grant is approved; off narrows at once. */}
      {detail.fullTrust !== undefined && <Row icon={ShieldCheck} title="Allow everything" titleTip={FULL_TRUST_TIP} testId="bot-full-trust">
        <span title={FULL_TRUST_TIP}><Switch label="Allow everything" checked={detail.fullTrust} onChange={(on) => {
          if (on) useBotsStore.setState({ dialog: { kind: 'fullTrust', botId: bot.id }, error: null })
          else void store().setPermission(bot.id, BOT_FULL_TRUST_PERMISSION, false)
        }} /></span>
      </Row>}
      {permissions.map((item, index) => {
        const off = item.mark ?? (item.gone ? 'Gone from Mousse' : undefined)
        return <Fragment key={item.id}><Row icon={permissionIcon(item)} className={`bot-about-permission${item.enabled === false ? ' is-off' : ''}${item.under ? ' indent' : ''}`}
          title={capital(item.title)} titleTip={item.note || undefined}
          {...(item.note ? { desc: item.note } : {})}
          {...(off ? { status: { text: off, tone: 'warn' as const } } : {})}>
          {item.builtIn || item.fromFullTrust ? null : <RemoveButton label={`Remove ${item.title}`} onRemove={() => void store().revokePermission(bot.id, item.id)} />}
          {item.enabled !== undefined && <span title={item.note}><Switch label={item.title} checked={item.enabled} onChange={(enabled) => void store().setPermission(bot.id, item.id, enabled)} /></span>}
        </Row>{index === commandsAt ? sandbox : null}</Fragment>
      })}
      {commandsAt < 0 ? sandbox : null}
    </div>
    {/* A bot of another computer uses that computer's extensions, which this one does not list. */}
    {bot.lives ? null : <BotExtensions botId={bot.id} />}
  </>
}

/** The bot's schedules by name: when each runs, what it does, and how it last went. `runs` undefined: not read yet. */
function AutomationsPage({ bot, runs, now }: { bot: BotSummary; runs: BotRunItem[] | undefined; now: number }) {
  if (!runs) return null
  if (!runs.length) return <p className="bot-about-empty">Only when you message it. Ask it to run on a schedule.</p>
  return <div className="bot-about-rows">
    {runs.map((run) => <Row key={run.id} className="bot-about-automation"
      title={run.name ?? scheduleText(run.label)}
      {...(run.paused ? { status: { text: 'Paused', tone: 'warn' as const } } : {})}
      desc={<>
        <span>{scheduleText(run.label)}{run.nextAt && !run.paused ? ` · next ${nextRunText(run.nextAt)}` : ''}</span>
        {run.does ? <span className="bot-about-does">{run.does}</span> : null}
        {run.lastAt ? <span>Last ran {agoText(run.lastAt, now)}{run.lastOutcome === 'failed' ? ', failed' : run.lastOutcome === 'stopped' ? ', stopped' : ''}</span> : null}
      </>}>
      <RemoveButton label={`Remove ${run.name ?? run.label}`} onRemove={() => void useBotsStore.getState().removeSchedule(bot.id, run.id)} />
      {/* A bot of another computer runs its automations there: this computer's Automations doesn't list them. */}
      {!bot.lives && <button type="button" className="settings-icon-btn" aria-label={`Open ${run.name ?? run.label} in Automations`} title="Open in Automations" onClick={() => useAppStore.getState().setScheduledOpen(true)}><ExternalLink size={14} /></button>}
    </Row>)}
  </div>
}
