import type { BrowserWindowConstructorOptions } from 'electron'
import { join } from 'node:path'

/** `onScreen` is false for the platform without one, of the tests, where Electron crashes with the buttons. */
export function windowOptions(onScreen = true): BrowserWindowConstructorOptions {
  return {
    title: 'Termo',
    width: 1200,
    height: 800,
    // Below this the side bar leaves no room for two columns of panes.
    minWidth: 800,
    minHeight: 480,
    backgroundColor: '#050506',
    // The page draws its top, where the window is dragged by. The system draws
    // only the buttons over it, so they work whatever the page is doing.
    titleBarStyle: 'hidden',
    ...(onScreen && { titleBarOverlay: { color: '#050506', symbolColor: '#c9c9cd', height: 63 } }),
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // A minimized window would take minutes to process what its terminals
      // receive, and the engine stops the programs that wait for it. The page
      // also stays visible then, so the layout is only saved 300 ms after a
      // change and on `pagehide`.
      backgroundThrottling: false
    }
  }
}

// Only a reload of the loaded page is allowed: Vite reloads that way in development.
export function isAllowedNavigation(targetUrl: string, currentUrl: string): boolean {
  return targetUrl === currentUrl
}
