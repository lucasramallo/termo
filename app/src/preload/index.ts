// The only thing the renderer can use outside the page. One function for each
// operation: there is no way to send an arbitrary channel.

import { contextBridge, ipcRenderer } from 'electron'
import { channels, type ConnectionStatus, type TermoApi } from '../shared/api'

/** Returns the function that stops listening. */
function listen<Args extends unknown[]>(channel: string, callback: (...args: Args) => void): () => void {
  const listener = (_: unknown, ...args: unknown[]) => callback(...(args as Args))
  ipcRenderer.on(channel, listener)
  return () => void ipcRenderer.removeListener(channel, listener)
}

const api: TermoApi = {
  platform: process.platform,
  state: () => ipcRenderer.invoke(channels.state),
  addProject: (area) => ipcRenderer.invoke(channels.addProject, area),
  removeProject: (id) => ipcRenderer.invoke(channels.removeProject, id),
  setArea: (change) => ipcRenderer.invoke(channels.setArea, change),
  createSession: (params) => ipcRenderer.invoke(channels.createSession, params),
  renameSession: (id, title) => ipcRenderer.invoke(channels.renameSession, id, title),
  closeSession: (id) => ipcRenderer.invoke(channels.closeSession, id),
  setSettings: (settings) => ipcRenderer.invoke(channels.setSettings, settings),
  pluginStates: () => ipcRenderer.invoke(channels.pluginStates),
  installPlugin: (agent) => ipcRenderer.invoke(channels.installPlugin, agent),
  removePlugin: (agent) => ipcRenderer.invoke(channels.removePlugin, agent),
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
  onEvent: (callback) => listen(channels.event, callback),
  onOutput: (callback) => listen(channels.output, callback),
  onConnection(callback) {
    let listening = true
    let changed = false
    const stop = listen(channels.connection, (status: ConnectionStatus) => {
      changed = true
      callback(status)
    })
    // The current status, unless a newer one has arrived meanwhile.
    void ipcRenderer.invoke(channels.connectionStatus).then((status: ConnectionStatus) => {
      if (listening && !changed) callback(status)
    })
    return () => {
      listening = false
      stop()
    }
  },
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
