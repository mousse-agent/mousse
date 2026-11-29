import { bindingFor, resolveOptionalBinding } from '../../shared/commands'
import { PILL_SHORTCUT_ACTIONS, type PillAction, type PillSettings, type PillShortcutCommand, type PillShortcutStatus } from '../../shared/pill'
import { menuAccelerator } from '../menu/menuTemplate'

const commands = Object.keys(PILL_SHORTCUT_ACTIONS) as PillShortcutCommand[]

export class PillGlobalShortcuts {
  private readonly waylandFallback: boolean
  private bindings: Array<string | null> = []
  private registered = false
  private status: PillShortcutStatus

  constructor(
    private readonly shortcuts: Pick<Electron.GlobalShortcut, 'register' | 'unregisterAll'>,
    private readonly platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
    private readonly dispatch: (action: PillAction, binding: string) => void,
    private readonly onChange: (status: PillShortcutStatus) => void
  ) {
    this.waylandFallback = platform === 'linux' &&
      (env.XDG_SESSION_TYPE?.toLowerCase() === 'wayland' || Boolean(env.WAYLAND_DISPLAY))
    this.status = { waylandFallback: this.waylandFallback, bindings: {} }
  }

  getStatus(): PillShortcutStatus {
    return this.status
  }

  update(settings: PillSettings): void {
    const bindings = settings.enabled && !this.waylandFallback
      ? commands.map((id) => resolveOptionalBinding(bindingFor(id, settings.shortcuts ?? {}, this.platform), this.platform))
      : []
    if (bindings.length === this.bindings.length && bindings.every((binding, index) => binding === this.bindings[index])) return

    if (this.registered) this.shortcuts.unregisterAll()
    this.bindings = bindings
    const status: PillShortcutStatus = { waylandFallback: this.waylandFallback, bindings: {} }
    const held = new Set<string>()
    bindings.forEach((binding, index) => {
      if (binding === null) return
      const id = commands[index]!
      status.bindings[id] = this.register(id, binding, held)
    })
    this.registered = held.size > 0
    this.status = status
    this.onChange(status)
  }

  private register(id: PillShortcutCommand, binding: string, held: Set<string>): NonNullable<PillShortcutStatus['bindings'][PillShortcutCommand]> {
    const accelerator = menuAccelerator(binding)
    if (!accelerator) return 'unsupported'
    if (held.has(accelerator)) return 'duplicate'
    try {
      if (!this.shortcuts.register(accelerator, () => this.dispatch(PILL_SHORTCUT_ACTIONS[id], binding))) return 'in-use'
    } catch {
      // The shared shortcut editor accepts keys the native backend may reject.
      return 'unsupported'
    }
    held.add(accelerator)
    return 'registered'
  }
}
