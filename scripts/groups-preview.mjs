/**
 * The build-time side of the Groups switch (`src/shared/groupsPreview.ts`): on only when the build's environment has
 * `VITE_MOUSSE_GROUPS_PREVIEW=1`. The app, the CLI bundle and the bundled changelog all take it from here, so a window,
 * its service and "What's new" agree.
 */
export function groupsPreviewOn(env = process.env) {
  return env.VITE_MOUSSE_GROUPS_PREVIEW === '1'
}

export function groupsPreviewDefine(env = process.env) {
  return { __MOUSSE_GROUPS_PREVIEW__: JSON.stringify(groupsPreviewOn(env)) }
}

/** Changelog lines that also say something about threads or bots, without their words about Groups. */
const SHARED_LINES = [
  ['in threads, bot chats and Groups,', 'in threads and bot chats,'],
  ['Groups and your bots stay as they are.', 'Your bots stay as they are.'],
  ['in a bot or Group chat', 'in a bot chat']
]
// The feature is always written with a capital. "Group by status" is the thread list's.
const ABOUT_GROUPS = /\bGroups?\b(?! by\b)/

/**
 * A changelog line as a build without Groups shows it: as it is, without its words about Groups, or null when it is
 * about them.
 */
export function changeWithoutGroups(text) {
  const rest = SHARED_LINES.reduce((line, [from, to]) => line.replace(from, to), text)
  return ABOUT_GROUPS.test(rest) ? null : rest
}
