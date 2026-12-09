/**
 * The preload of every page in the in-app browser, registered on its sessions by `registerBrowserGuestPreload` (not
 * on Windows). It only corrects what the page is told about passkeys (`reportPasskeySupportHonestly`) and gives the
 * page nothing. It runs sandboxed, so the build writes it as CommonJS (`browserGuest.cjs`).
 */
import { contextBridge } from 'electron'
import { reportPasskeySupportHonestly } from '../shared/browser/passkeyCapabilities'

contextBridge.executeInMainWorld({ func: reportPasskeySupportHonestly })
