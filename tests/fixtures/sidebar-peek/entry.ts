// The app's frame with the sidebar closed and its hover peek open, nested the way App.tsx nests them: the edge strip
// and the overlay pane sit inside .app-workspace, beside the chat, after the rail.
document.getElementById('root')!.innerHTML = `
<div class="app">
  <div class="titlebar"></div>
  <div class="app-content">
    <nav class="navigation-rail"></nav>
    <div class="app-workspace" style="display:flex;flex:1;min-width:0;min-height:0">
      <div class="threads-sidebar-edge-trigger" aria-hidden="true"></div>
      <div class="sliding-threads-pane sliding-threads-pane--overlay is-expanded" style="--threads-pane-width:280px;--threads-pane-layout-width:280px">
        <div class="sliding-threads-pane-clip"><div class="sliding-threads-pane-content"><aside class="threads-sidebar"></aside></div></div>
      </div>
      <aside class="sidebar" style="flex:1"></aside>
    </div>
  </div>
</div>`

const rect = (selector: string) => {
  const { left, right, top, bottom } = document.querySelector(selector)!.getBoundingClientRect()
  return { left, right, top, bottom }
}
Object.assign(window, { qa: {
  measure: () => ({
    rail: rect('.navigation-rail'),
    trigger: rect('.threads-sidebar-edge-trigger'),
    pane: rect('.sliding-threads-pane--overlay'),
    sidebar: rect('.sliding-threads-pane--overlay .threads-sidebar'),
    // What the pointer meets just right of the rail, half way down: the peek, not the chat behind a gap.
    besideRail: (() => {
      const rail = document.querySelector('.navigation-rail')!.getBoundingClientRect()
      return document.elementFromPoint(rail.right + 2, rail.top + rail.height / 2)?.closest('.sliding-threads-pane, .sidebar')?.className ?? null
    })()
  })
} })
