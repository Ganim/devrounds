import { useEffect } from 'react'
import { useDevicePref } from '../data/prefs.ts'

export type Theme = 'dark' | 'light'

/**
 * The theme on screen: the device pref, else light, as the cx-env V2 panel (page-v2.html boots `devrounds.theme`, light
 * unless it says dark). Keeps `data-theme` on <html> in step after the boot script in data/prefs.ts set it, including
 * when another tab changes it.
 */
export function useTheme(): Theme {
  const theme = useDevicePref('theme') ?? 'light'
  useEffect(() => {
    document.documentElement.dataset.theme = theme
  }, [theme])
  return theme
}
