import { createRoot } from 'react-dom/client'
import { startFaceFrameStore } from '../components/bots/face/faceRenderer'
import { PillApp } from './PillApp'
import { startPill } from './startPill'
import '../styles/global.css'
import '../styles/polish.css'
import '../styles/specular.css'
import '../styles/geist-fonts.css'
import '../styles/threads-sidebar.css'
import '../styles/thread-filter.css'
// Quick chat's reply toast and its ask buttons and typing row.
import '../styles/toast.css'
import '../styles/bots.css'
// Meeting notes' start card: the shared switch and buttons.
import '../styles/settings.css'
import '../styles/pill.css'

// Bot faces: the pictures saved in earlier runs, so the face shows its real picture from its first paint. The face
// makes the shared renderer itself when it mounts; the pill does not warm it ahead of time.
startFaceFrameStore()
startPill()
createRoot(document.getElementById('root')!).render(<PillApp />)
