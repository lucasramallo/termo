import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, shell } from 'electron'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { channels } from '../shared/api'
import { AgentActivation } from './agent-activation'
import { createAgentPlugins } from './agent-plugins'
import { CodexLimitsReader } from './codex-limits'
import { DaemonLink } from './daemon-link'
import { daemonPath, ensureDaemon } from './daemon-process'
import { registerIpc } from './ipc'
import { macMenu } from './menu'
import { Notifications } from './notifications'
import { isAllowedNavigation, windowOptions } from './window'

let mainWindow: BrowserWindow | undefined
let activation: AgentActivation | undefined
let codexLimits: CodexLimitsReader | undefined

function send(channel: string, ...args: unknown[]): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, ...args)
}

function bringWindow(): void {
  if (!mainWindow) return createWindow()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show()
  mainWindow.focus()
}

const notifications = new Notifications({
  Notification,
  window: () => {
    if (!mainWindow) return 'none'
    return mainWindow.isFocused() && !mainWindow.isMinimized() ? 'active' : 'inactive'
  },
  onRequest: () => {
    // Before the focus, or the session on screen until now would count as seen.
    send(channels.openSession)
    bringWindow()
  }
})

const link = new DaemonLink({
  connect: (handlers) =>
    ensureDaemon({
      binary: daemonPath(process.env, {
        packaged: app.isPackaged,
        devBinary: join(import.meta.dirname, '../../../target/debug/termod'),
        resourcesPath: process.resourcesPath
      }),
      env: process.env,
      handlers
    }),
  onStatus: (status) => {
    if (status === 'lost') {
      notifications.forget()
      activation?.forget()
      codexLimits?.forget()
    }
    send(channels.connection, status)
  },
  onEvent: (event) => {
    send(channels.event, event)
    notifications.receive(event)
    activation?.receive(event)
    codexLimits?.receive(event)
  },
  onState: (state) => {
    notifications.learn(state)
    activation?.learn(state)
  },
  // A copy: the data is a view of a larger buffer, which would be sent whole.
  onOutput: (id, offset, data) => send(channels.output, id, offset, new Uint8Array(data))
})

function createWindow(): void {
  const window = new BrowserWindow(windowOptions(app.commandLine.getSwitchValue('ozone-platform') !== 'headless'))
  mainWindow = window

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', (event) => {
    if (!isAllowedNavigation(event.url, window.webContents.getURL())) event.preventDefault()
  })
  // A page that was reloaded or is gone will never acknowledge its output.
  window.webContents.on('did-navigate', () => link.detachAll())
  window.webContents.on('render-process-gone', () => link.detachAll())
  window.on('closed', () => {
    mainWindow = undefined
    // Without a window there are none, and a click would find nothing to bring.
    notifications.closeAll()
    link.detachAll()
  })

  const devServerUrl = process.env['ELECTRON_RENDERER_URL']
  if (devServerUrl) {
    void window.loadURL(devServerUrl)
  } else {
    void window.loadFile(join(import.meta.dirname, '../renderer/index.html'))
  }
}

function start(): void {
  app.on('second-instance', bringWindow)

  void app.whenReady().then(() => {
    // The default menu is in English and would steal terminal shortcuts such as Ctrl+W.
    // macOS has one of ours, since copy, paste and quit depend on it there.
    Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate(macMenu()) : null)

    const plugins = createAgentPlugins({ dataDir: app.getPath('userData'), env: process.env })
    activation = new AgentActivation({
      plugins,
      onActive: (agent) => send(channels.pluginActive, agent)
    })
    codexLimits = new CodexLimitsReader({
      read: () => plugins.codexLimits(),
      onChange: (limits) => send(channels.codexLimitsRead, limits)
    })
    registerIpc({
      ipcMain,
      window: () => mainWindow,
      link,
      notifications,
      plugins: activation,
      codexLimits,
      dataDir: app.getPath('userData'),
      dialog,
      shell,
      clipboard
    })
    void link.connect()
    codexLimits.refresh()
    createWindow()

    app.on('activate', () => {
      if (!mainWindow) createWindow()
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit()
  })
}

// One instance per data directory: the lock lives in `userData`.
const dataDir = process.env['TERMO_DATA_DIR']
if (dataDir) {
  mkdirSync(resolve(dataDir), { recursive: true, mode: 0o700 })
  app.setPath('userData', resolve(dataDir))
}
if (app.requestSingleInstanceLock()) start()
else app.quit()
