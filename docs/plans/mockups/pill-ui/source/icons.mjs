// Build assets/icons.js: the app's icon names (src/renderer/lib/icons.tsx, Hugeicons) as the app renders them,
// plus a few Hugeicons the app does not import yet (marked "new" in EXTRA). node source/icons.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const repo = join(root, '../../../..')
const require = createRequire(join(repo, 'package.json'))
const source = readFileSync(join(repo, 'src/renderer/lib/icons.tsx'), 'utf8')
const imports = Object.fromEntries([...source.matchAll(/import (\w+) from '@hugeicons\/core-free-icons\/(\w+)'/g)].map((m) => [m[1], m[2]]))
const exportsMap = Object.fromEntries([...source.matchAll(/export const (\w+) = \/\* @__PURE__ \*\/ ?createIcon\('\w+', (\w+)\)/g)].map((m) => [m[1], m[2]]))
const EXTRA = { MicOff: 'MicOff01Icon', Headphones: 'HeadphonesIcon', AiVoice: 'AiVoiceIcon', VoiceToText: 'VoiceToTextIcon', SpeechToText: 'SpeechToTextIcon', NotebookPen: 'NotebookPenIcon', Record: 'RecordIcon', AudioWave: 'AudioWave01Icon', ClosedCaption: 'ClosedCaptionIcon', CursorText: 'CursorTextIcon', PiP: 'PictureInPictureIcon', PiPOn: 'PictureInPictureOnIcon', KeyboardIcon: 'KeyboardIcon', StopCircle: 'StopCircleIcon', PauseCircle: 'PauseCircleIcon', HeadsetOff: 'HeadsetOffIcon', Mouse: 'Mouse01Icon', Shuffle: 'ShuffleIcon' }
const wanted = ['Mic', 'VolumeHigh', 'Pause', 'Play', 'Stop', 'Square', 'X', 'Check', 'ArrowUp', 'ExternalLink', 'MessageSquare', 'MessagesSquare', 'MessageSquarePlus', 'Settings', 'MoreHorizontal', 'Keyboard', 'StickyNote', 'AlertTriangle', 'CircleAlert', 'CircleCheck', 'Loader2', 'Download', 'Lock', 'Shield', 'ShieldCheck', 'Eye', 'EyeOff', 'Minus', 'Maximize', 'ArrowShrink', 'GripVertical', 'Sparkles', 'Monitor', 'Cloud', 'Laptop', 'Clock', 'Bot', 'ChevronDown', 'ChevronRight', 'ChevronUp', 'FileText', 'Pin', 'PinOff', 'Palette', 'Smile', 'Moon', 'AppWindow', 'Search', 'Paperclip', 'Plus', 'Wrench', 'Terminal', 'Copy', 'RefreshCw', 'Trash2', 'Plug', 'Info', 'User', 'Globe', 'HardDrive', 'Zap', 'Brain', 'Activity', 'Folder', 'Layers', 'Inbox', 'Bell', 'Hash', 'Radio', 'Edit', 'Server', 'GitBranch', 'Wand2', 'FlaskConical', 'ArrowLeft', 'RotateCcw']
const attr = (attrs) => Object.entries(attrs).filter(([k]) => k !== 'key').map(([k, v]) => `${k.replace(/[A-Z]/g, (c) => '-' + c.toLowerCase())}="${v}"`).join(' ')
const render = (mod) => { let data = require(`@hugeicons/core-free-icons/${mod}`); data = data.default ?? data; return data.map(([tag, a]) => `<${tag} ${attr({ ...a, stroke: 'currentColor', strokeLinecap: 'round', strokeLinejoin: 'round' })}></${tag}>`).join('') }
const out = {}; const missing = []
for (const name of wanted) { const mod = imports[exportsMap[name]]; if (!mod) { missing.push(name); continue } out[name] = render(mod) }
for (const [name, mod] of Object.entries(EXTRA)) { try { out[name] = render(mod) } catch { missing.push(name + '(' + mod + ')') } }
writeFileSync(join(root, 'assets/icons.js'), `// Hugeicons as the app renders them (source/icons.mjs). icon(name, size, strokeWidth) returns an inline SVG.
window.ICONS = ${JSON.stringify(out)};
window.icon = (name, size = 14, sw = 2) => '<svg class="ic" width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke-width="' + sw + '" aria-hidden="true">' + (window.ICONS[name] || '') + '</svg>';
`)
console.log(Object.keys(out).length, 'icons; missing:', missing.join(', ') || 'none')
