/**
 * The build-time side of the Groups switch (`src/shared/groupsPreview.ts`): on only when the build's environment has
 * `VITE_MOUSSE_GROUPS_PREVIEW=1`. The app and the CLI bundle both take it from here, so a window and its service agree.
 */
export function groupsPreviewDefine(env = process.env) {
  return { __MOUSSE_GROUPS_PREVIEW__: JSON.stringify(env.VITE_MOUSSE_GROUPS_PREVIEW === '1') }
}
