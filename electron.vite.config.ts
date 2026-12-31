import { cpSync, existsSync, readFileSync } from 'fs'
import { basename, resolve } from 'path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { asciiSourcePlugin } from './scripts/ascii-source.mjs'
import { compactMainPlugin } from './scripts/compact-main.mjs'
import { esmShimPlacementPlugin } from './scripts/esm-shim-placement.mjs'
import { buildChangelog } from './scripts/changelog.mjs'

const pdfjsCmapsDir = resolve(__dirname, 'node_modules/pdfjs-dist/cmaps')

/** Serves PDF.js CMaps in dev and copies them beside the renderer output in prod so composite-font PDFs render offline. */
function pdfjsCmapsPlugin() {
  return {
    name: 'pdfjs-cmaps',
    configureServer(server: { middlewares: { use: (prefix: string, fn: (req: { url?: string }, res: { statusCode: number; setHeader: (k: string, v: string) => void; end: (data?: Buffer) => void }, next: () => void) => void) => void } }) {
      server.middlewares.use('/pdfjs/cmaps', (req, res, next) => {
        const raw = (req.url ?? '').split('?')[0] ?? ''
        const file = basename(raw)
        if (!file || file !== raw.replace(/^\/+/, '')) {
          next()
          return
        }
        const full = resolve(pdfjsCmapsDir, file)
        if (!existsSync(full)) {
          next()
          return
        }
        res.statusCode = 200
        res.setHeader('Content-Type', 'application/octet-stream')
        res.end(readFileSync(full))
      })
    },
    writeBundle(options: { dir?: string }) {
      if (!options.dir || !existsSync(pdfjsCmapsDir)) return
      cpSync(pdfjsCmapsDir, resolve(options.dir, 'pdfjs/cmaps'), { recursive: true })
    }
  }
}

/**
 * A sandboxed preload cannot load an ES module, and the preload build has one output format (ES, for the main window's
 * `index.mjs`). The named entries import nothing but `electron`, so their chunk is rewritten to CommonJS
 * (`require('electron')`) and written as `<name>.cjs`. Any other import (a shared chunk) fails the build instead of
 * shipping a guest preload that cannot run.
 */
function sandboxedPreloadPlugin(names: string[]) {
  return {
    name: 'sandboxed-preload-cjs',
    generateBundle(this: { emitFile: (file: { type: 'asset'; fileName: string; source: string }) => void }, _options: unknown, bundle: Record<string, { type: string; name?: string; isEntry?: boolean; imports?: string[]; code?: string; fileName: string }>) {
      for (const [fileName, chunk] of Object.entries(bundle)) {
        if (chunk.type !== 'chunk' || !chunk.isEntry || !chunk.name || !names.includes(chunk.name)) continue
        const shared = (chunk.imports ?? []).filter((id) => id !== 'electron')
        if (shared.length) throw new Error(`${chunk.name} preload must not share chunks: ${shared.join(', ')}`)
        let code = chunk.code ?? ''
        code = code.replace(/import\s*\{([^}]*)\}\s*from\s*["']electron["'];?/g, (_match, names: string) =>
          `const {${names.replace(/\s+as\s+/g, ': ')}} = require("electron");`)
        code = code.replace(/^export\s*\{\s*\};?\s*$/m, '')
        if (/^\s*(import|export)\b/m.test(code)) throw new Error(`${chunk.name} preload kept an ES import or export`)
        delete bundle[fileName]
        this.emitFile({ type: 'asset', fileName: `${chunk.name}.cjs`, source: code })
      }
    }
  }
}

const mousseVersion: string = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf-8')).version
// What changed in each version, from CHANGELOG.md, for Settings and "What's new" (scripts/changelog.mjs). Release
// builds set MOUSSE_CHANGELOG_STRICT so a checkout without the git history fails instead of misfiling lines.
const mousseChangelog = buildChangelog({ root: __dirname, version: mousseVersion, strict: process.env.MOUSSE_CHANGELOG_STRICT === '1' })
const rendererPort = process.env.MOUSSE_RENDERER_PORT ? Number(process.env.MOUSSE_RENDERER_PORT) : 5713
if (!Number.isInteger(rendererPort) || rendererPort < 1024 || rendererPort > 65535) {
  throw new Error('MOUSSE_RENDERER_PORT must be an integer between 1024 and 65535')
}

const config = defineConfig({
  main: {
    resolve: {
      alias: {
        'highlight.js/lib/index.js': 'highlight.js'
      }
    },
    plugins: [externalizeDepsPlugin(), esmShimPlacementPlugin(), compactMainPlugin()],
    build: {
      rollupOptions: {
        plugins: [
          asciiSourcePlugin(),
          {
            name: 'normalize-highlight-js-external',
            renderChunk(code) {
              // The dependency externalizer emits resolved filenames. These
              // subpaths must instead match highlight.js's package exports;
              // language filenames otherwise resolve to a doubled .js suffix.
              const normalized = code.replace(
                /(["'])highlight\.js\/lib\/(index|core|common|languages\/[\w-]+)\.js\1/g,
                (_match, quote: string, subpath: string) =>
                  `${quote}${subpath === 'index' ? 'highlight.js' : `highlight.js/lib/${subpath}`}${quote}`
              )
              return normalized === code ? null : { code: normalized, map: null }
            }
          }
        ],
        // By default the bundler removes dead code last, which prints the code again and undoes compactMainPlugin.
        output: { minify: false },
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          cli: resolve(__dirname, 'src/main/cli.ts'),
          // The Cursor host runs as its own process (`ELECTRON_RUN_AS_NODE`), one per Cursor instance.
          cursorHost: resolve(__dirname, 'src/mms/harness/hosts/cursorHost.ts'),
          // Pi's single-request worker (`pi:worker`) runs as its own process, one per request.
          piWorker: resolve(__dirname, 'src/mms/harness/pi/worker.ts')
        },
        // Keep the public package id. Vite's dependency externalizer resolves
        // highlight.js to lib/index.js, which is not an exported ESM subpath.
        external: ['@cursor/sdk', 'bun:sqlite', 'highlight.js']
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        plugins: [asciiSourcePlugin(), sandboxedPreloadPlugin(['extensionPanelGuest'])],
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          // Extension panel guests (`<webview src="mousse-ext://…">`) run sandboxed; see sandboxedPreloadPlugin.
          extensionPanelGuest: resolve(__dirname, 'src/preload/extensionPanelGuest.ts')
        }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    // The package version, which release builds stamp before building (shown in settings).
    define: {
      __MOUSSE_VERSION__: JSON.stringify(mousseVersion),
      __MOUSSE_CHANGELOG__: JSON.stringify(mousseChangelog)
    },
    resolve: {
      alias: [
        // Read aloud runs Kokoro on the CPU WebAssembly build only; the default entry bundles the
        // 21 MB WebGPU build that is never used.
        { find: /^onnxruntime-web$/, replacement: 'onnxruntime-web/wasm' },
        // The package exports do not expose dist/*; the worker imports the runtime files as assets.
        { find: '@onnxruntime-web-dist', replacement: resolve(__dirname, 'node_modules/onnxruntime-web/dist') }
      ]
    },
    optimizeDeps: {
      // The local speech workers load only when a voice or dictation model first runs. Bundling
      // their dependencies at startup keeps that first run from re-optimizing mid-session.
      include: ['kokoro-js', 'phonemizer', '@huggingface/transformers', 'onnxruntime-web'],
      // The alias looks like a package, so the dev server would pre-bundle the `?url` runtime
      // import. That fails the whole optimization and the worker cannot load.
      exclude: ['@onnxruntime-web-dist']
    },
    // Module workers can import dynamically, which needs ES output instead of IIFE.
    worker: { format: 'es' },
    server: { host: '127.0.0.1', port: rendererPort, strictPort: true },
    build: {
      // Pages and panels load as their own chunks (src/renderer/lib/lazySurfaces.tsx), but their styles stay in
      // the one stylesheet loaded at startup: shared rules (markdown, settings controls) style the first paint
      // too, and nothing restyles when a chunk arrives.
      cssCodeSplit: false,
      // electron-vite defaults to unminified output, including production renderer builds.
      minify: 'oxc',
      cssMinify: 'esbuild',
      rollupOptions: {
        plugins: [asciiSourcePlugin()],
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          pill: resolve(__dirname, 'src/renderer/pill.html')
        }
      }
    },
    plugins: [
      tailwindcss(),
      react(),
      pdfjsCmapsPlugin()
    ]
  }
})

// `npm run build` (scripts/build-app.mjs) builds the renderer beside the rest, one process each.
const part = process.env.MOUSSE_BUILD_PART
export default part === 'renderer' ? { renderer: config.renderer }
  : part === 'main' ? { main: config.main, preload: config.preload }
  : config
