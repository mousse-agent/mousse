import { createRoot } from 'react-dom/client'
import { startFaceFrameStore, warmFaceRendererAfterPaint } from '../components/bots/face/faceRenderer'
import { PillApp } from './PillApp'
import { startPill } from './startPill'
import '../styles/global.css'
import '../styles/polish.css'
import '../styles/specular.css'
import '../styles/geist-fonts.css'
import '../styles/threads-sidebar.css'
import '../styles/thread-filter.css'
import '../styles/pill.css'

// Bot faces: the pictures saved in earlier runs, so the face shows its real picture from its first paint.
startFaceFrameStore()
startPill()
createRoot(document.getElementById('root')!).render(<PillApp />)
// The live face: start its shader once the bead has painted, as the main window does.
warmFaceRendererAfterPaint()
