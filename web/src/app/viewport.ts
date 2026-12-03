// The on-screen keyboard shrinks the visual viewport but not the layout one on iOS: publish its height (--vvh) and the
// keyboard's (--kb) so a bottom sheet sits above the keyboard instead of under it (cx-env page-v2.html, visualViewport
// block; P5 design §3 call 9).
export function publishViewport() {
  const vv = window.visualViewport
  if (!vv) return
  // In CSS px: under V2's desktop zoom (.9, v2.css) a px length is drawn at zoom × its size, so the screen measures are
  // divided back, or the session modal (height from --vvh) ends short of the tab bar.
  const sync = () => {
    const root = document.documentElement.style
    const z = Number.parseFloat(getComputedStyle(document.documentElement).zoom) || 1
    root.setProperty('--vvh', `${vv.height / z}px`)
    root.setProperty('--kb', `${Math.max(0, window.innerHeight - vv.height - vv.offsetTop) / z}px`)
  }
  vv.addEventListener('resize', sync)
  vv.addEventListener('scroll', sync)
  // The zoom comes with data-ui="v2", which the shell sets after this first reading.
  new MutationObserver(sync).observe(document.documentElement, { attributes: true, attributeFilter: ['data-ui'] })
  sync()
}
