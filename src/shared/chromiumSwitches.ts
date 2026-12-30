/** The part of Electron's `app.commandLine` that reads and sets Chromium switches. */
export interface SwitchCommandLine {
  getSwitchValue(name: string): string
  appendSwitch(name: string, value?: string): void
}

/**
 * Adds `item` to a comma-separated switch such as `enable-features`, keeping what is already there
 * from the command line or an earlier call. A second `appendSwitch` with the same name replaces the
 * first, so every addition to a list switch goes through here. Call before `app` is ready.
 */
export function addToSwitchList(commandLine: SwitchCommandLine, name: string, item: string): void {
  const items = commandLine.getSwitchValue(name).split(',').filter(Boolean)
  if (!items.includes(item)) commandLine.appendSwitch(name, [...items, item].join(','))
}

/**
 * Chromium writes a WebGL program to its disk cache (`GPUCache`) only when the page reads
 * `LINK_STATUS` straight after linking. The bot face renderer waits for the link by polling
 * `COMPLETION_STATUS_KHR` so the window keeps drawing, and that link was compiled again on every
 * launch (about 2.5 s on a Windows PC with ANGLE on Direct3D 11).
 *
 * `ANGLEPerContextBlobCache` (Chromium `gpu/config/gpu_finch_features.cc`) gives each GL context its
 * own ANGLE blob cache callback (`GL_ANGLE_blob_cache`), so a program reaches the disk cache however
 * its link is waited for. This covers every WebGL context, the in-app browser's pages included. Where
 * Skia draws through ANGLE's GL (Ganesh), it also sends ANGLE's programs for Skia to Skia's shader
 * cache and doubles that cache's size. It is off by default in Chromium 150 and later, on every
 * platform; Chromium added it in 2024 (crrev.com/c/5898398) and expects to turn it on by default.
 * An unknown feature name is ignored, so if Chromium drops it, programs are compiled each launch again.
 */
export const KEEP_GPU_PROGRAMS_FEATURE = 'ANGLEPerContextBlobCache'

/**
 * A Chromium feature the app turns off (`disable-features`): with it, a web page moved to a window of another scale keeps
 * the old scale for its pictures. Browser tabs are made in a hidden window, which has scale 1 on Wayland, so on a screen at
 * 1.25 the picture of a tab in the panel was enlarged, missed the page's right and bottom and had open lists in the wrong
 * place, and an agent's clicks by it missed.
 *
 * `NativeViewHostManagesLayers` (Chromium `ui/views/views_features.cc`; in 152, not yet in 150) moves a page's layer before its window.
 * The layer then reports the new scale while the page is in no window, and `RenderWidgetHostViewAura::OnDeviceScaleFactorChanged`
 * drops it. The feature is on by default on Linux only; without it Chromium works as 150 did, and as it does on Windows.
 * An unknown name is ignored: should Chromium drop it with the fault still there, the picture test of
 * `tests/nativeTabs-electron.test.ts` fails.
 */
export const STALE_PAGE_SCALE_FEATURE = 'NativeViewHostManagesLayers'

/**
 * Sets a WebRTC field trial (`force-fieldtrials`, `Name/Group/Name/Group/`), keeping the ones already there. A trial named
 * on the command line stays as it is: Chromium refuses a list with one trial in two groups. Call before `app` is ready.
 */
export function addFieldTrial(commandLine: SwitchCommandLine, trial: string, group: string): void {
  const parts = commandLine.getSwitchValue('force-fieldtrials').split('/').filter(Boolean)
  // A name that starts with * is a trial that is active from the start.
  if (parts.some((part, index) => index % 2 === 0 && part.replace(/^\*/, '') === trial)) return
  commandLine.appendSwitch('force-fieldtrials', `${[...parts, trial, group].join('/')}/`)
}

/**
 * The echo canceller's faster way to see that there is no echo, as with headphones (WebRTC `modules/audio_processing/aec3/
 * transparent_mode.cc`; off by default in Chromium 152). Until it sees that, it takes the person's voice for the echo of the
 * reply. By default that lasts for about the first reply of a voice chat: what the person said over it was cut so much that
 * it was heard late or not at all. With this trial it sees it once the reply has played for about 1.6 s; what is said over
 * an earlier part is still cut. Over simulated loudspeakers the reply interrupted itself no more often than without it.
 * It holds for every microphone in the app with echo cancellation: voice chat, meeting recording and pages in browser tabs.
 * An unknown name is ignored: should WebRTC drop it, the first reply is as hard to interrupt as it was.
 */
export const HEADPHONES_SEEN_SOONER_TRIAL = 'WebRTC-Aec3TransparentModeHmm'
