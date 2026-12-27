import type { BrowserWindowConstructorOptions } from 'electron'
import { join } from 'node:path'

export function windowOptions(): BrowserWindowConstructorOptions {
  return {
    title: 'Termo',
    width: 1200,
    height: 800,
    minHeight: 480,
    backgroundColor: '#050506',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false
    }
  }
}
