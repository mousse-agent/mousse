import { MOUSSE_MCP_SERVER_NAME, MOUSSE_RELAY_SERVER_NAME } from './mcpNames'

/**
 * What a bot's chat says when the owner's own Codex config switches on a feature that adds a tool Mousse can't switch off
 * for one thread (`CODEX_BOT_FEATURES_REFUSED`): the turn does not run while it is on.
 */
export function codexBotSettingText(features: readonly string[]): string {
  return `Codex's own setting ${features.map((name) => `"${name}"`).join(', ')} is on, and my work can't run with it. Switch it off in Codex's config.toml to let me work here.`
}

/**
 * What a bot's chat says when its turn does not run because the owner's own Codex config can't be read: neither the MCP
 * servers to switch off nor the features a thread can't switch off (`CODEX_BOT_FEATURES_REFUSED`) can be checked.
 */
export const CODEX_BOT_SETUP_UNREADABLE_TEXT = 'Mousse couldn\'t read Codex\'s own settings, so my work can\'t run on it now.'

/** Codex recursively merges server tables, so an attachment cannot erase the owner's leftover keys. */
export function codexBotMcpCollisionText(names: readonly string[], files: readonly string[] = ["Codex's config.toml"]): string {
  const plural = names.length > 1
  return `Your Codex config has ${plural ? 'MCP servers' : 'an MCP server'} named ${names.map((name) => `"${name}"`).join(' and ')}, ${plural ? 'names' : 'a name'} Mousse needs for my work. Rename ${plural ? 'them' : 'it'} in ${files.join(' and ')} to let me work on Codex.`
}

/** Whether a bot's run failed with one of these texts, which its chat shows as they are. */
export function isCodexBotRefusal(reason: string): boolean {
  return [[MOUSSE_MCP_SERVER_NAME], [MOUSSE_RELAY_SERVER_NAME], [MOUSSE_MCP_SERVER_NAME, MOUSSE_RELAY_SERVER_NAME]].some((names) => {
    const prefix = codexBotMcpCollisionText(names).split('. Rename ')[0]! + '. Rename ' + (names.length > 1 ? 'them' : 'it') + ' in '
    return reason.startsWith(prefix) && reason.endsWith(' to let me work on Codex.')
  }) ||
    reason === CODEX_BOT_SETUP_UNREADABLE_TEXT ||
    /^Codex's own setting ".+" is on, and my work can't run with it\./.test(reason)
}
