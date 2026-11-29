import type { BrowserWindow } from 'electron'

export type WindowRole = 'main' | 'pill'

export class WindowRoles {
  private main: BrowserWindow | null = null
  private readonly roles = new WeakMap<BrowserWindow, WindowRole>()

  constructor(main?: BrowserWindow) {
    if (main) this.register(main, 'main')
  }

  register(window: BrowserWindow, role: WindowRole): void {
    if (role === 'main') {
      if (this.main) this.roles.delete(this.main)
      this.main = window
    } else if (this.main === window) {
      this.main = null
    }
    this.roles.set(window, role)
  }

  getMain(): BrowserWindow | null {
    return this.main && !this.main.isDestroyed() ? this.main : null
  }

  roleOf(window: BrowserWindow): WindowRole | undefined {
    return this.roles.get(window)
  }
}
