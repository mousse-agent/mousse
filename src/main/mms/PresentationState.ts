/**
 * Client-side presentation state for the GUI.
 * Thread selection is local; daemon remains the authority for thread data.
 */

export class PresentationState {
  private activeThreadId: string | null = null
  /** The profile the selection belongs to, once the window opened one. */
  private profileId: string | null = null
  private readonly sideThreads = new Set<string>()

  /** The window opens `profileId`: a thread it showed in another profile is no selection in this one. */
  enterProfile(profileId: string): void {
    if (this.profileId !== null && this.profileId !== profileId) this.activeThreadId = null
    this.profileId = profileId
  }

  getActiveThreadId(): string | null {
    return this.activeThreadId
  }

  setActiveThreadId(threadId: string | null): void {
    this.activeThreadId = threadId
  }

  showsSideThread(threadId: string): boolean {
    return this.sideThreads.has(threadId)
  }

  setSideThreadFocused(threadId: string, focused: boolean): void {
    if (focused) this.sideThreads.add(threadId)
    else this.sideThreads.delete(threadId)
  }

  getShownThreadIds(): string[] {
    return [...new Set([...(this.activeThreadId ? [this.activeThreadId] : []), ...this.sideThreads])]
  }
}
