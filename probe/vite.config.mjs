import { defineConfig } from 'vite'
import path from 'node:path'
const dist = path.resolve(import.meta.dirname, '../node_modules/onnxruntime-web/dist')
export default defineConfig({
  root: import.meta.dirname, base: './', define: { __MOUSSE_VERSION__: '"0"', __MOUSSE_CHANGELOG__: '""' },
  resolve: { alias: [{ find: /^onnxruntime-web$/, replacement: 'onnxruntime-web/wasm' }, { find: '@onnxruntime-web-dist', replacement: dist }] },
  build: { outDir: path.join(import.meta.dirname, 'dist'), emptyOutDir: true, target: 'chrome140' }, worker: { format: 'es' }
})
