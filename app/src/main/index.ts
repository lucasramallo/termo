import { app, BrowserWindow, Menu } from 'electron'
import { join } from 'node:path'
import { isAllowedNavigation, windowOptions } from './window'

function createWindow(): void {
  const window = new BrowserWindow(windowOptions())

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => {
    if (!isAllowedNavigation(event.url, window.webContents.getURL())) event.preventDefault()
  })

  const devServerUrl = process.env['ELECTRON_RENDERER_URL']
  if (devServerUrl) {
    void window.loadURL(devServerUrl)
  } else {
    void window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

void app.whenReady().then(() => {
  // The default menu is in English and would steal terminal shortcuts such as Ctrl+W.
  // macOS keeps it, since copy, paste and quit depend on it there.
  if (process.platform !== 'darwin') Menu.setApplicationMenu(null)

  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
