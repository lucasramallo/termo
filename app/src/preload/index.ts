// The only thing the renderer can use outside the page. One function for each
// operation: there is no way to send an arbitrary channel.

import { contextBridge, ipcRenderer } from 'electron'
import { channels, type ConnectionStatus, type TermoApi, type UpdateState } from '../shared/api'

/** Returns the function that stops listening. */
function listen<Args extends unknown[]>(channel: string, callback: (...args: Args) => void): () => void {
  const listener = (_: unknown, ...args: unknown[]) => callback(...(args as Args))
  ipcRenderer.on(channel, listener)
  return () => void ipcRenderer.removeListener(channel, listener)
}

/** Also tells the current value, unless a newer one arrives meanwhile. */
function follow<T>(changes: string, current: string, callback: (value: T) => void): () => void {
  let listening = true
  let changed = false
  const stop = listen(changes, (value: T) => {
    changed = true
    callback(value)
  })
  void ipcRenderer.invoke(current).then((value: T) => {
    if (listening && !changed) callback(value)
  })
  return () => {
    listening = false
    stop()
  }
}

const api: TermoApi = {
  platform: process.platform,
  state: () => ipcRenderer.invoke(channels.state),
  addProject: (area) => ipcRenderer.invoke(channels.addProject, area),
  removeProject: (id) => ipcRenderer.invoke(channels.removeProject, id),
  setArea: (change) => ipcRenderer.invoke(channels.setArea, change),
  createSession: (params) => ipcRenderer.invoke(channels.createSession, params),
  conversations: () => ipcRenderer.invoke(channels.conversations),
  renameSession: (id, title) => ipcRenderer.invoke(channels.renameSession, id, title),
  colorSession: (id, color) => ipcRenderer.invoke(channels.colorSession, id, color),
  closeSession: (id) => ipcRenderer.invoke(channels.closeSession, id),
  addService: (params) => ipcRenderer.invoke(channels.addService, params),
  updateService: (params) => ipcRenderer.invoke(channels.updateService, params),
  removeService: (id) => ipcRenderer.invoke(channels.removeService, id),
  startService: (params) => ipcRenderer.invoke(channels.startService, params),
  restartService: (params) => ipcRenderer.invoke(channels.restartService, params),
  stopService: (id) => ipcRenderer.invoke(channels.stopService, id),
  startContainer: (id) => ipcRenderer.invoke(channels.startContainer, id),
  stopContainer: (id) => ipcRenderer.invoke(channels.stopContainer, id),
  restartContainer: (id) => ipcRenderer.invoke(channels.restartContainer, id),
  openContainerLogs: (params) => ipcRenderer.invoke(channels.openContainerLogs, params),
  listContainers: () => ipcRenderer.invoke(channels.listContainers),
  setEnvironment: (change) => ipcRenderer.invoke(channels.setEnvironment, change),
  removeEnvironment: (id) => ipcRenderer.invoke(channels.removeEnvironment, id),
  startEnvironment: (id) => ipcRenderer.invoke(channels.startEnvironment, id),
  stopEnvironment: (id) => ipcRenderer.invoke(channels.stopEnvironment, id),
  answerRequest: (id, accept, revision) => ipcRenderer.invoke(channels.answerRequest, id, accept, revision),
  stopDetected: (id) => ipcRenderer.invoke(channels.stopDetected, id),
  adoptDetected: (params) => ipcRenderer.invoke(channels.adoptDetected, params),
  watchMonitor: (on) => ipcRenderer.invoke(channels.watchMonitor, on),
  setSettings: (settings) => ipcRenderer.invoke(channels.setSettings, settings),
  pluginStates: () => ipcRenderer.invoke(channels.pluginStates),
  installPlugin: (name) => ipcRenderer.invoke(channels.installPlugin, name),
  removePlugin: (name) => ipcRenderer.invoke(channels.removePlugin, name),
  codexLimits: () => ipcRenderer.invoke(channels.codexLimits),
  refreshCodexLimits: () => ipcRenderer.send(channels.refreshCodexLimits),
  seen: (id) => ipcRenderer.send(channels.seen, id),
  resize: (id, cols, rows) => ipcRenderer.send(channels.resize, id, cols, rows),
  attach: (id) => ipcRenderer.invoke(channels.attach, id),
  detach: (id) => ipcRenderer.send(channels.detach, id),
  ack: (id, offset) => ipcRenderer.send(channels.ack, id, offset),
  input: (id, data) => ipcRenderer.send(channels.input, id, data),
  loadLayout: () => ipcRenderer.invoke(channels.loadLayout),
  saveLayout: (layout) => ipcRenderer.send(channels.saveLayout, layout),
  copy: (text) => ipcRenderer.send(channels.copy, text),
  paste: () => ipcRenderer.invoke(channels.paste),
  openLink: (url) => ipcRenderer.send(channels.openLink, url),
  restartDaemon: () => ipcRenderer.invoke(channels.restartDaemon),
  updateApp: (endSessions) => ipcRenderer.invoke(channels.update, endSessions),
  onEvent: (callback) => listen(channels.event, callback),
  onOutput: (callback) => listen(channels.output, callback),
  onConnection: (callback) => follow<ConnectionStatus>(channels.connection, channels.connectionStatus, callback),
  onUpdateState: (callback) => follow<UpdateState>(channels.updateChanged, channels.updateState, callback),
  onPluginActive: (callback) => listen(channels.pluginActive, callback),
  onCodexLimits: (callback) => listen(channels.codexLimitsRead, callback),
  onOpenSession(callback) {
    const take = async () => {
      const id: number | undefined = await ipcRenderer.invoke(channels.requestedSession)
      if (id === undefined) return
      callback(id)
      // Only now: a page being reloaded never gets here, and the next one asks again.
      ipcRenderer.send(channels.openedSession, id)
    }
    const stop = listen(channels.openSession, () => void take())
    void take()
    return stop
  }
}

contextBridge.exposeInMainWorld('termo', api)
