import type { BrowserWindowConstructorOptions } from 'electron'
import { join } from 'node:path'

export function windowOptions(): BrowserWindowConstructorOptions {
  return {
    title: 'Termo',
    width: 1200,
    height: 800,
    // Below this the side bar leaves no room for two columns of panes.
    minWidth: 800,
    minHeight: 480,
    backgroundColor: '#050506',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      // A minimized window would take minutes to process what its terminals
      // receive, and the engine stops the programs that wait for it.
      backgroundThrottling: false
    }
  }
}

// Only a reload of the loaded page is allowed: Vite reloads that way in development.
export function isAllowedNavigation(targetUrl: string, currentUrl: string): boolean {
  return targetUrl === currentUrl
}
