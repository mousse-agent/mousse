// The open actions read these from the current profile's Chat settings.
let botThreads = true
let subagents = true

export function setSidePanelSettings(next: { openBotThreadsInSidePanel: boolean; openSubagentsInSidePanel: boolean }): void {
  botThreads = next.openBotThreadsInSidePanel
  subagents = next.openSubagentsInSidePanel
}

export function getOpenBotThreadsInSidePanel(): boolean {
  return botThreads
}

export function getOpenSubagentsInSidePanel(): boolean {
  return subagents
}
