import { Fragment, type ReactNode } from 'react'
import { formatBinding } from '../../shared/commands'
import type { MainView } from '../../shared/types'
import { useCommandBindings, useCommands } from '../commands/commandRegistry'
import { Bot, FileText, FolderOpen, GitCompare, GitPullRequest, Globe, MessagesSquare, Terminal } from '../lib/icons'
import { SURFACE_CHOICES, openSurface, type SurfaceChoice } from '../lib/surfaces'
import { preloadSurface } from '../lib/lazySurfaces'
import { useAppStore } from '../stores/appStore'
import { useBrowserThread } from '../stores/nativeBrowserStore'

const ICONS = {
  browser: Globe,
  terminal: Terminal,
  files: FolderOpen,
  git: GitCompare,
  pullRequest: GitPullRequest,
  sideChats: MessagesSquare,
  agents: Bot,
  documents: FileText
} as const

/** Browsers and terminals can have several tabs; the menu always adds one. */
export function surfaceMenuLabel(choice: SurfaceChoice): string {
  if (choice.id === 'browser') return 'New browser tab'
  return choice.id === 'terminal' ? 'New terminal' : choice.label
}

/**
 * The choices a thread has: Browser only where the thread may have its own browser here (`threadHasBrowser`), or a
 * thread of another computer, which shows that computer's.
 */
function choicesFor(browser: boolean): SurfaceChoice[] {
  return browser ? SURFACE_CHOICES : SURFACE_CHOICES.filter((choice) => choice.id !== 'browser')
}

/**
 * The panels a user can add. As the "+" menu (`menu`) the rows are menu items, panels that are
 * already open say "Open" and focus their tab, except Browser and Terminal which add tabs.
 * No shortcut hints show, since shortcuts only work while the empty picker is on screen.
 *
 * In a thread of another computer (`threadComputer` names it) a terminal runs there and the row
 * says so; "Local terminal" beside it stays on this computer.
 */
export function SurfaceChoiceList({
  menu = false,
  openViews,
  threadComputer,
  browser = false,
  onFocusOpen,
  onPick
}: {
  menu?: boolean
  openViews?: ReadonlySet<MainView>
  threadComputer?: string
  /** The thread may have a browser here. */
  browser?: boolean
  onFocusOpen?: (view: MainView) => void
  onPick?: () => void
}) {
  const remote = menu && threadComputer !== undefined
  return (
    <ul className="surface-menu-list" role={menu ? 'none' : undefined}>
      {choicesFor(browser).map((choice) => (
        <Fragment key={choice.id}>
          <li role={menu ? 'none' : undefined}>
            {menu
              ? <SurfaceMenuItem
                choice={choice}
                // A thread of another computer has one Browser, that computer's: it opens, or shows as open.
                open={(choice.id !== 'browser' || remote) && choice.id !== 'terminal' && !!openViews?.has(choice.id)}
                {...(remote && choice.id === 'browser' ? { label: 'Browser' } : {})}
                where={remote && (choice.id === 'terminal' || choice.id === 'browser') ? threadComputer : undefined}
                onFocusOpen={onFocusOpen}
                onPick={onPick}
              />
              : <SurfacePickerRow choice={choice} />}
          </li>
          {remote && choice.id === 'terminal' && (
            <li role="none">
              <SurfaceMenuItem choice={choice} open={false} local onPick={onPick} />
            </li>
          )}
        </Fragment>
      ))}
    </ul>
  )
}

function SurfaceMenuItem({
  choice,
  open,
  local = false,
  where,
  label,
  onFocusOpen,
  onPick
}: {
  choice: SurfaceChoice
  open: boolean
  /** Opens this computer's terminal or browser tab in a thread of another computer. */
  local?: boolean
  /** The computer the new tab runs on, when it is not this one. */
  where?: string
  /** Its words, when not the choice's own. */
  label?: string
  onFocusOpen?: (view: MainView) => void
  onPick?: () => void
}) {
  const Icon = ICONS[choice.id]
  const words = label ?? surfaceMenuLabel(choice)
  return (
    <button
      type="button"
      role="menuitem"
      className="surface-menu-row"
      title={where ? `${words} on ${where}` : undefined}
      onPointerEnter={() => preloadSurface(choice.id)}
      onFocus={() => preloadSurface(choice.id)}
      onClick={() => {
        if (open && onFocusOpen) onFocusOpen(choice.id)
        else openSurface(choice.id, choice.id === 'terminal', local ? { local: true } : {})
        onPick?.()
      }}
    >
      <span className="surface-menu-row-label">
        <Icon size={16} strokeWidth={1.8} />
        {local ? 'Local terminal' : words}
      </span>
      {open && <span className="surface-menu-state">Open</span>}
      {where && <span className="surface-menu-state">{where}</span>}
    </button>
  )
}

function SurfacePickerRow({ choice }: { choice: SurfaceChoice }) {
  const binding = useCommandBindings()[choice.commandId]
  const platform = useAppStore((state) => state.appInfo?.platform) ?? ''
  return <PanelPickerRow icon={ICONS[choice.id]} label={choice.label} shortcut={binding ? formatBinding(binding, platform) : undefined} onIntent={() => preloadSurface(choice.id)} onPick={() => openSurface(choice.id)} />
}

/** One row of an empty panel's picker: its icon and name, and the shortcut that opens it when it has one. */
export function PanelPickerRow({ icon: Icon, label, shortcut, onIntent, onPick }: {
  icon: typeof Globe
  label: string
  shortcut?: string
  onIntent?: () => void
  onPick: () => void
}) {
  return (
    <button type="button" className="surface-menu-row" onPointerEnter={onIntent} onFocus={onIntent} onClick={onPick}>
      <span className="surface-menu-row-label">
        <Icon size={16} strokeWidth={1.8} />
        {label}
      </span>
      {shortcut && <kbd className="surface-menu-key">{shortcut}</kbd>}
    </button>
  )
}

/** An empty panel: one muted line and its rows, centred in the pane. The app panel's picker and a bot's side panel show it. */
export function PanelPicker({ children }: { children: ReactNode }) {
  return (
    <div className="surface-picker">
      <p className="surface-picker-title">Add a panel</p>
      <ul className="surface-menu-list">{children}</ul>
    </div>
  )
}

/**
 * The empty main area. While it is on screen the surface commands are registered, so B/T/F/D/R (or
 * whatever the profile bound) open a panel; the registry applies the text-field and overlay rules. The
 * palette lists the same commands everywhere through palette-only handlers (`useAppCommands`).
 */
export function OpenSurfacePicker({ children }: { children?: ReactNode } = {}) {
  // A thread of another computer shows that computer's browser of it.
  const remote = useAppStore((s) => Boolean(s.threads.find((thread) => thread.id === s.activeThreadId)?.node))
  const choices = choicesFor(useBrowserThread() !== null || remote)
  useCommands(choices.map((choice) => ({ id: choice.commandId, run: () => openSurface(choice.id) })))

  return (
    <PanelPicker>
      {choices.map((choice) => <li key={choice.id}><SurfacePickerRow choice={choice} /></li>)}
      {children}
    </PanelPicker>
  )
}
