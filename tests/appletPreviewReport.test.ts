import { describe, expect, it } from 'vitest'
import { APPLET_PREVIEW_REPORT_LIMIT, appletPreviewFlags, formatAppletPreview, type AppletPreviewFrameResult } from '../src/shared/appletPreview'

/** The report's rules that real pages rarely hit: tiny pages, and pages whose names or findings would flood it. */
const frame = (over: Partial<AppletPreviewFrameResult> & { contentHeight?: number; outline?: string[] }): AppletPreviewFrameResult => {
  const { contentHeight, outline, ...rest } = over
  return {
    name: 'chat', width: 736, heights: [{ ms: 40, height: 120 }], ready: true, unsettled: false, errors: [], console: [], ...rest,
    scan: { width: 726, scrollWidth: 726, contentHeight: contentHeight ?? 120, outline: outline ?? ['body 726×120'], outlineCut: 0, flags: [], truncated: false }
  }
}

describe('the preview report', () => {
  it('does not call a stable page shorter than the smallest frame unsettled, and does call a page that outgrew its report', () => {
    expect(appletPreviewFlags(frame({ heights: [{ ms: 40, height: 32 }], contentHeight: 20 }))).toEqual([])
    // A page that sets its own frame with mousseApplet.resize() is taller than its content by choice.
    expect(appletPreviewFlags(frame({ heights: [{ ms: 40, height: 47 }, { ms: 90, height: 600 }], contentHeight: 47 }))).toEqual([])
    expect(appletPreviewFlags(frame({ heights: [{ ms: 40, height: 140 }], contentHeight: 1980 })).map((flag) => flag.code)).toEqual(['not-settled'])
  })

  it('stays within its limit whatever the page holds', () => {
    const long = 'x'.repeat(5000)
    const errors = Array.from({ length: 8 }, (_, index) => `${index} ${long}`)
    const outline = Array.from({ length: 24 }, () => `div.${long}`)
    const report = formatAppletPreview({ frames: [frame({ errors, outline })], ms: 900 }, { title: long, theme: 'dark' })
    expect(report.length).toBeLessThanOrEqual(APPLET_PREVIEW_REPORT_LIMIT + 40)
    for (const line of report.split('\n')) expect(line.length).toBeLessThanOrEqual(200)
  })
})
