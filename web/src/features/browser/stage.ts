import type { DrawerViewport } from '../../data/contract.ts'

// The drawer's stage: what the page draws is a picture of the remote page, and what the person does on it goes back
// as input at the page's own CSS pixels (providers/playwright/drawer-driver.ts), whatever size the picture is shown at.

/** The window sizes the drawer offers; `mobile` turns on touch and the mobile viewport meta on the remote page. */
export const VIEWPORTS: { value: string; label: string; viewport: DrawerViewport }[] = [
  { value: 'desktop', label: 'Desktop 1280 × 800', viewport: { width: 1280, height: 800, mobile: false } },
  { value: 'wide', label: 'Wide 1440 × 900', viewport: { width: 1440, height: 900, mobile: false } },
  { value: 'tablet', label: 'Tablet 820 × 1180', viewport: { width: 820, height: 1180, mobile: true } },
  { value: 'phone', label: 'Phone 390 × 844', viewport: { width: 390, height: 844, mobile: true } },
]

export const viewportOf = (value: string): DrawerViewport =>
  (VIEWPORTS.find((v) => v.value === value) ?? VIEWPORTS[0]).viewport

type Box = { left: number; top: number; width: number; height: number }

/**
 * The page point under client point (`x`, `y`) on a picture of `page` px drawn into `box` (the canvas keeps the
 * picture's aspect, so the scale is one number per axis); null outside the picture.
 */
export function pagePoint(
  x: number,
  y: number,
  box: Box,
  page: { width: number; height: number },
): { x: number; y: number } | null {
  if (box.width <= 0 || box.height <= 0) return null
  const px = ((x - box.left) * page.width) / box.width
  const py = ((y - box.top) * page.height) / box.height
  if (px < 0 || py < 0 || px >= page.width || py >= page.height) return null
  return { x: Math.round(px * 10) / 10, y: Math.round(py * 10) / 10 }
}

/** CDP's modifier bits of a DOM event: Alt 1, Ctrl 2, Meta 4, Shift 8. */
export const modifiersOf = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }): number =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0)

export const buttonOf = (button: number): 'left' | 'middle' | 'right' =>
  button === 1 ? 'middle' : button === 2 ? 'right' : 'left'

/**
 * The address typed into the bar as the drawer opens it: a bare host gets https, a local one http. The control plane
 * and the hub refuse anything but http(s) and about:blank (drawer-protocol.ts drawerUrlProblem).
 */
export function addressOf(typed: string): string {
  const text = typed.trim()
  if (text === '' || text === 'about:blank') return 'about:blank'
  if (/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^(localhost|[\w.-]+):\d+/i.test(text)) return text
  const local = /^(localhost|127\.|\[::1\]|[\w-]+\.localhost)/i.test(text)
  return `${local ? 'http' : 'https'}://${text}`
}
