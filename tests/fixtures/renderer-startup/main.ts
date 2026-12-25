import { app, BrowserWindow } from 'electron'
import { runWithoutGpu } from '../electronWithoutGpu.mjs'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const directory = process.env.MOUSSE_RENDERER_STARTUP_DIRECTORY!
app.setPath('userData', join(directory, 'user-data'))
runWithoutGpu({ app, BrowserWindow })
app.on('window-all-closed', () => {})
setTimeout(() => app.exit(1), 15000).unref()
const delay = (ms: number) => new Promise(done => setTimeout(done, ms))

async function main() {
  await app.whenReady(); app.dock?.hide()
  const window = new BrowserWindow({ show: false, webPreferences: { offscreen: true, backgroundThrottling: false, contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const rendererErrors: string[] = []
  window.webContents.on('console-message', event => { if (event.level === 'error') rendererErrors.push(event.message) })
  const execute = <T,>(code: string): Promise<T> => window.webContents.executeJavaScript(code)
  async function until(code: string) {
    for (let index = 0; index < 100; index++) { if (await execute<boolean>(code)) return; await delay(20) }
    throw new Error(`Startup condition timed out: ${code}; ${JSON.stringify(await execute('({calls:window.qa?.calls,errors:window.qa?.errors,text:document.body.innerText})'))}; ${rendererErrors.join('\n')}`)
  }
  // Reads settled styles: with reduced motion every property still transitions for 0.01 ms (global.css), so wait for
  // every running transition to end. Spinners are animations, not transitions, and are left alone.
  const settle = () => execute(`(async () => {
    await new Promise(done => requestAnimationFrame(done))
    await Promise.all(document.getAnimations().filter(animation => animation instanceof CSSTransition).map(animation => animation.finished.catch(() => undefined)))
    await new Promise(done => requestAnimationFrame(done))
  })()`)
  try {
    await window.loadFile(join(directory, 'index.html'))
    await until("!!document.querySelector('.navigation-rail') && qa.calls.filter(row=>row.method==='profiles.status').length>=2")
    // Let mount effects settle with both trusted bootstrap responses held.
    await delay(100)
    const before = await execute('({calls:qa.calls,ready:qa.ready(),profile:qa.profile(),scheduled:!!document.querySelector(".automations-page"),main:!!document.querySelector(".main-area"),skeleton:!!document.querySelector("[data-workspace-loading=connection]"),titlebar:!!document.querySelector(".titlebar"),theme:document.documentElement.dataset.theme,surface:getComputedStyle(document.documentElement).getPropertyValue("--surface-base").trim(),acrylic:document.documentElement.dataset.acrylic})')
    await execute('qa.fail()')
    await until("document.querySelector('[data-workspace-loading=connection] [role=alert]')?.textContent.includes('Controlled workspace service unavailable')")
    const failed = await execute('({ready:qa.ready(),main:!!document.querySelector(".main-area"),skeleton:!!document.querySelector("[data-workspace-loading=connection]"),error:document.querySelector("[data-workspace-loading=connection] [role=alert]")?.textContent})')
    const previous = await execute<number>("qa.calls.filter(row=>row.method==='profiles.status').length")
    await execute("document.querySelector('[data-workspace-loading=connection] button').click()")
    await until(`qa.calls.filter(row=>row.method==='profiles.status').length>${previous} && !document.querySelector('[data-workspace-loading=connection] [role=alert]')`)
    await execute('qa.bind()')
    await until('qa.ready()')
    await until("qa.ready() && !!document.querySelector('.automations-page')")
    await delay(100)
    const after = await execute('({calls:qa.calls,ready:qa.ready(),profile:qa.profile(),errors:qa.errors,scheduled:!!document.querySelector(".automations-page"),main:!!document.querySelector(".main-area"),workspaceReady:qa.workspaceReady(),skeleton:!!document.querySelector("[data-workspace-loading=content]"),transcript:!!document.querySelector(".startup-transcript")})')
    await execute('qa.hydrate()')
    await until("qa.workspaceReady() && !!document.querySelector('.startup-transcript') && !document.querySelector('[data-workspace-loading]')")
    const hydrated = await execute('({workspaceReady:qa.workspaceReady(),transcript:!!document.querySelector(".startup-transcript"),errors:qa.errors})')
    // A fresh profile opens first-run setup over the app, which cannot be used behind it until setup closes.
    await until("document.querySelector('.app').inert && !!document.querySelector('.onb-page')")
    await execute("[...document.querySelectorAll('.onb-page button')].find(button=>button.textContent==='Skip setup').click()")
    await until("!document.querySelector('.app').inert && !document.querySelector('.onb-page')")
    const workspaceSize = await execute('({width:document.querySelector(".app").offsetWidth,height:document.querySelector(".app").offsetHeight})')
    await execute('window.retainedWorkspace=document.querySelector(".startup-transcript")')
    const acrylic = []
    for (const [theme, intensity] of [['blacksphere-plus', 20], ['blacksphere-plus', 90], ['github-dark', 55], ['light', 55]]) {
      await execute(`qa.acrylic(${JSON.stringify(theme)},${intensity})`)
      await settle()
      acrylic.push(await execute(`(() => {
        const style = element => ({background:getComputedStyle(element).backgroundColor,image:getComputedStyle(element).backgroundImage});
        const divider = getComputedStyle(document.querySelector('.resizer')).backgroundColor;
        return {root:style(document.querySelector('.app')),panes:[...document.querySelectorAll('.sidebar,.threads-sidebar,.navigation-rail,.titlebar,.main-area,.main-area>.header')].map(element => ({...style(element),chatPane:element.matches('.sidebar')})),dividerAlpha:Number(divider.match(/\\/\\s*([\\d.]+)/)?.[1] ?? divider.match(/,\\s*([\\d.]+)\\)$/)?.[1]),visiblePanes:[...document.querySelectorAll('.main-area>.keep-mounted-stack>.keep-mounted-pane')].filter(element=>getComputedStyle(element).display!=='none' && getComputedStyle(element).opacity!=='0').length};
      })()`))
    }
    const overlays = []
    const railPages = []
    // Opening another page must replace the previous page, even if it was open.
    for (const page of ['settings', 'automations']) {
      await execute(`qa.overlay(${JSON.stringify(page)},true)`)
      const visiblePages = `document.querySelectorAll('.settings-page:not([hidden]),.automations-page:not([hidden])').length`
      if (page === 'settings') {
        await until(`document.querySelector('.app').inert && !document.querySelector('.settings-page').hidden`)
        await settle()
        overlays.push(await execute(`(() => {
          const workspace=document.querySelector('.app'),page=document.querySelector('.overlay-page:not([hidden])');
          return {workspaceVisibility:getComputedStyle(workspace).visibility,workspaceInert:workspace.inert,workspaceSize:{width:workspace.offsetWidth,height:workspace.offsetHeight},visiblePages:${visiblePages},headerBackground:getComputedStyle(page.querySelector('.overlay-titlebar')).backgroundColor,workspaceRetained:retainedWorkspace===document.querySelector('.startup-transcript')};
        })()`))
      } else {
        // Rail pages replace the workspace inside the shell; the chrome and navigation stay live.
        await until(`!document.querySelector('.app').inert && !document.querySelector('.${page}-page').hidden`)
        await settle()
        railPages.push(await execute(`(() => {
          const app=document.querySelector('.app'),page=document.querySelector('.${page}-page');
          return {appVisibility:getComputedStyle(app).visibility,appInert:app.inert,insideShell:app.contains(page),workspaceDisplay:getComputedStyle(document.querySelector('.app-workspace')).display,navigationVisible:getComputedStyle(document.querySelector('.navigation-rail')).display!=='none',visiblePages:${visiblePages},workspaceRetained:retainedWorkspace===document.querySelector('.startup-transcript')};
        })()`))
      }
    }
    await execute('qa.overlay("scheduled",false)')
    await until('!document.querySelector(".app").inert && getComputedStyle(document.querySelector(".app-workspace")).display !== "none"')
    await settle()
    const restored = await execute('({visibility:getComputedStyle(document.querySelector(".app")).visibility,inert:document.querySelector(".app").inert,retained:retainedWorkspace===document.querySelector(".startup-transcript")})')
    writeFileSync(join(directory, 'evidence.json'), JSON.stringify({ before, failed, after, hydrated, acrylic, overlays, railPages, restored, workspaceSize, rendererErrors }))
  } finally { window.destroy() }
  app.exit(0)
}
void main().catch(error => { console.error(error); app.exit(1) })
