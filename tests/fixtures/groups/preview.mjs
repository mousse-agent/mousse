import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import { createServer } from 'vite'

const SAMPLE_CHANGES = `export class MessageChanges {
  make() { throw Object.assign(new Error('not here'), { code: 'unavailable' }) }
  list() { return [] }
  drop() {}
}`
// Only a new picture of a person asks for a hash, and nobody uploads one here.
const SAMPLE_CRYPTO = `export const createHash = () => { throw new Error('not here') }`

// Run from the repository root. The same mounted controls as Chats, without a daemon.
const server = await createServer({
  configFile: false,
  plugins: [tailwindcss(), {
    name: 'without-the-service',
    enforce: 'pre',
    // The sample chat keeps edits as the service does, which needs its disk and vault. A page in a browser has neither.
    resolveId: (id) => (id === 'node:crypto' ? '\0sample-crypto' : null),
    load: (id) => id === '\0sample-crypto' ? SAMPLE_CRYPTO
      : /\/src\/mms\/groups\/messageChanges\.ts$/.test(id.split('?')[0].replaceAll('\\', '/')) ? SAMPLE_CHANGES : null
  }],
  esbuild: { jsx: 'automatic' },
  resolve: {
    alias: [
      { find: /^onnxruntime-web$/, replacement: 'onnxruntime-web/wasm' },
      { find: '@onnxruntime-web-dist', replacement: resolve('node_modules/onnxruntime-web/dist') }
    ]
  },
  optimizeDeps: { exclude: ['@onnxruntime-web-dist'] },
  define: { __MOUSSE_VERSION__: '"preview"', __MOUSSE_CHANGELOG__: '""' },
  server: { host: '127.0.0.1', port: 5429, strictPort: true }
})
await server.listen()
console.log('http://127.0.0.1:5429/tests/fixtures/groups/preview.html?view=channel&theme=dark')
console.log('Views: collapsed, general, tree, create, group, channel, access, offline, requests, settings (part=people, bots, permissions, advanced), bots, bots-group (with many=1 for a large Group)')
console.log('Tools of a bot: permissions with as=sam and tools=on, empty, changed, readers or refused, and page=settings for the line that opens them')
console.log('Chat: chat, with sending=waits or fails')
console.log(
  'Group creation: new-group, join-side, zero, ready, server, review, connected, signin, pending, pending-slow, failed, remove, full, refused, latency, consent'
)
console.log(
  'Invitations: invite-settings, invite, invite-qr, invite-error, invite-expired, invite-revoked, invite-created'
)
console.log(
  'Join: join, join-offline, join-private, join-managed, join-expired, join-signin, join-name, join-pending, join-denied, join-returning, join-approved'
)
