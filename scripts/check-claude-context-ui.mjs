import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'esbuild'
import electron from 'electron'

const directory = await mkdtemp(join(tmpdir(), 'mousse-claude-context-ui-'))
try {
  await writeFile(
    join(directory, 'preload.cjs'),
    `require('electron').contextBridge.exposeInMainWorld('mousse', {platform:process.platform})`
  )
  await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: 'tsx',
      contents: `
    import React from 'react';import {createRoot} from 'react-dom/client';
    import {ComposerFooter} from './src/renderer/components/ComposerFooter';
    import {normalizeContextSettings} from './src/shared/settings';
    import {setContextRingInComposer} from './src/renderer/lib/contextRingSetting';
    import {takePendingSettingsRequest} from './src/renderer/lib/settingsNavigation';
    import {useAppStore} from './src/renderer/stores/appStore';
    const measured={percent:20,used:20000,limit:100000,modelName:'claude-reported-model',source:'measured',processedTokens:30000,categories:[{label:'Conversation',color:'#aaa',tokens:20000}]};
    const unknown={percent:0,used:80,limit:0,modelName:'opus:low',source:'estimated',categories:[{label:'Conversation',color:'#aaa',tokens:80}]};
    const noop=()=>{};
    setContextRingInComposer(true);
    function Fixture(){const[provider,setProvider]=React.useState('claude-subscription');const[usage,setUsage]=React.useState(unknown);const[open,setOpen]=React.useState(false);
      return <><button id="known" onClick={()=>{setProvider('claude-subscription');setUsage(measured);setOpen(false)}}>Known</button><button id="api" onClick={()=>{setProvider('anthropic');setUsage(measured);setOpen(false)}}>API</button><button id="native-other" onClick={()=>{setProvider('antigravity');setOpen(false)}}>Other native</button>
      <ComposerFooter run={{
        providers: [{ id: provider, llmProvider: provider, label: provider, models: [{ id: 'opus:low', label: 'Opus' }],
          ...(provider === 'antigravity' ? { caps: { contextUsage: 'none' } } : {}) }],
        selectedProviderId: provider, selectedModelId: 'opus:low', modelMenuOpen: false,
        onModelMenuOpenChange: noop, onModelSelect: noop, onOpenSettings: noop,
        contextUsage: usage, contextCompactionSetting: normalizeContextSettings(),
        contextOpen: open, onContextOpenChange: setOpen
      }}/>
      <button id="settings-state" onClick={()=>{
        document.body.dataset.settingsOpen=String(useAppStore.getState().settingsOpen);
        document.body.dataset.settingsRequest=JSON.stringify(takePendingSettingsRequest());
      }}>Read settings</button></>}
    createRoot(document.getElementById('root')).render(<Fixture/>);
  `
    },
    outfile: join(directory, 'renderer.js'),
    bundle: true,
    platform: 'browser',
    jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.svg': 'dataurl', '.webp': 'dataurl', '.png': 'dataurl' }
  })
  await writeFile(
    join(directory, 'fixture.html'),
    '<html><body><div id="root"></div><script src="renderer.js"></script></body></html>'
  )
  await writeFile(
    join(directory, 'main.cjs'),
    `
    const {app,BrowserWindow}=require('electron');const assert=require('node:assert/strict');const {join}=require('node:path');
    app.setPath('userData',join(process.argv[2],'user-data'));
    const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
    app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,webPreferences:{preload:join(process.argv[2],'preload.cjs'),sandbox:true,contextIsolation:true}});
      win.webContents.on('console-message',event=>console.log('renderer',event.message));
      try{await win.loadFile(join(process.argv[2],'fixture.html'));await pause(100);const js=code=>win.webContents.executeJavaScript(code);const click=async selector=>{await js('document.querySelector('+JSON.stringify(selector)+').click()');await pause(30)};
        assert.equal(await js('!!document.querySelector(".context-usage-btn")'),false);
        await click('#known');await click('.context-usage-btn');
        const text=await js('document.querySelector(".context-usage-popover").textContent');
        assert(text.includes('20%'));assert(text.includes('20K of 100K'));assert(text.includes('30K tokens across model calls'));
        await click('[aria-label="Change Compact context"]');await click('#settings-state');assert.equal(await js('document.body.dataset.settingsOpen'),'true');
        assert.deepEqual(await js('JSON.parse(document.body.dataset.settingsRequest)'), { section: 'agents', anchor: 'agents-context-compaction' });
        await click('#api');assert(await js('!!document.querySelector(".context-usage-btn")'));
        await click('#native-other');assert.equal(await js('!!document.querySelector(".context-usage-btn")'),false);
        console.log('Context UI passed: measured usage, unknown capacity, Compact context settings, and provider capabilities.');win.destroy();app.quit();
      }catch(error){console.error(error);win.destroy();app.exit(1)}
    });
  `
  )
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  await new Promise((resolve, reject) => {
    const child = spawn(
      electron,
      [
        join(directory, 'main.cjs'),
        directory,
        ...(process.platform === 'linux' ? ['--ozone-platform=x11'] : [])
      ],
      { env, stdio: 'inherit' }
    )
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.once('exit', (code) => {
      clearTimeout(timer)
      code === 0 ? resolve() : reject(new Error('Claude context UI check failed: ' + code))
    })
  })
} finally {
  await rm(directory, { recursive: true, force: true })
}
