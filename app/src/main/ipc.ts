// The handlers behind `window.termo`. Everything that arrives is checked: the
// sender and the type of each argument.

import type { BrowserWindow, Clipboard, Dialog, IpcMain, IpcMainEvent, IpcMainInvokeEvent, Shell } from 'electron'
import { channels, type PluginName, type Result, type ServicePlace } from '../shared/api'
import {
  COLORS,
  type Color,
  type Container,
  type Environment,
  type EnvironmentItem,
  type OpenKind,
  type Project,
  type Service,
  type Settings
} from '../shared/protocol'
import type { AgentActivation } from './agent-activation'
import type { Conversations } from './conversations'
import type { CodexLimitsReader } from './codex-limits'
import { connectionLost } from './daemon-client'
import type { DaemonLink } from './daemon-link'
import { isLayout, loadLayout, saveLayout } from './layout-store'
import type { Notifications } from './notifications'
import type { Updater } from './updater'

export interface IpcDependencies {
  ipcMain: Pick<IpcMain, 'handle' | 'on'>
  window(): BrowserWindow | undefined
  link: DaemonLink
  notifications: Pick<Notifications, 'requestedSession' | 'opened'>
  updater: Pick<Updater, 'state' | 'update'>
  plugins: Pick<AgentActivation, 'states' | 'install' | 'remove'>
  codexLimits: Pick<CodexLimitsReader, 'current' | 'refreshInSight'>
  conversations: Pick<Conversations, 'list'>
  /** Where the layout is kept. */
  dataDir: string
  dialog: Pick<Dialog, 'showOpenDialog'>
  shell: Pick<Shell, 'openExternal'>
  clipboard: Pick<Clipboard, 'readText' | 'writeText'>
}

const invalid: Result<never> = { ok: false, code: 'invalid_params', message: 'Parâmetros inválidos.' }

const isInteger = (value: unknown, min: number, max: number): value is number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
const isId = (value: unknown) => isInteger(value, 0, 0xffff_ffff)
const isSize = (value: unknown) => isInteger(value, 1, 0xffff)
const isString = (value: unknown): value is string => typeof value === 'string'
const isKind = (value: unknown): value is OpenKind => value === 'shell' || value === 'claude' || value === 'codex'
const isColor = (value: unknown) => value === null || COLORS.includes(value as Color)
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString)
/** Where a service runs and its port, without what was left out. Undefined if they make no sense. */
function placeOf({ folder, port }: Record<string, unknown>): ServicePlace | undefined {
  if (folder !== undefined && !isString(folder)) return undefined
  if (port !== undefined && port !== null && !isSize(port)) return undefined
  return { ...(folder !== undefined && { folder }), ...(port !== undefined && { port: port as number | null }) }
}

/** With what the engine knows of it, and nothing else. */
function itemOf(value: unknown): EnvironmentItem | undefined {
  const { key, needs, type, serviceId, folder, files, service } = (value ?? {}) as Record<string, unknown>
  if (!isString(key) || !isStrings(needs)) return undefined
  if (type === 'service') return isString(serviceId) ? { key, needs, type, serviceId } : undefined
  if (type !== 'container' || !isString(folder) || !isStrings(files) || !isString(service)) return undefined
  return { key, needs, type, folder, files, service }
}

const isPlugin = (value: unknown): value is PluginName =>
  value === 'claude' || value === 'codex' || value === 'codex-services'

const voided = async (result: Promise<Result<unknown>>): Promise<Result<void>> => {
  const answer = await result
  return answer.ok ? { ok: true, value: undefined } : answer
}

export function registerIpc(deps: IpcDependencies): void {
  const { ipcMain, link, dataDir } = deps

  const fromOurPage = (event: IpcMainEvent | IpcMainInvokeEvent) => {
    const contents = deps.window()?.webContents
    return contents !== undefined && event.sender === contents && event.senderFrame === contents.mainFrame
  }
  const handle = (channel: string, refused: unknown, run: (...args: unknown[]) => unknown) =>
    ipcMain.handle(channel, (event, ...args) => (fromOurPage(event) ? run(...args) : refused))
  const on = (channel: string, run: (...args: unknown[]) => void) =>
    ipcMain.on(channel, (event, ...args) => {
      if (fromOurPage(event)) run(...args)
    })

  handle(channels.state, invalid, () => link.state())
  handle(channels.connectionStatus, null, () => link.status)
  handle(channels.requestedSession, undefined, () => deps.notifications.requestedSession())
  handle(channels.restartDaemon, invalid, () => link.connect())

  handle(channels.updateState, null, () => deps.updater.state)
  handle(channels.update, invalid, (endSessions) =>
    typeof endSessions === 'boolean' ? deps.updater.update(endSessions) : invalid
  )

  handle(channels.addProject, invalid, async (area): Promise<Result<Project | null>> => {
    if (area !== undefined && !isString(area)) return invalid
    const engine = link.pid
    // Not worth asking for a folder that cannot be added.
    const lost = () => {
      const { code, message } = connectionLost()
      return { ok: false as const, code, message }
    }
    if (engine === undefined) return lost()
    const chosen = await deps.dialog.showOpenDialog(deps.window()!, {
      title: 'Adicionar projeto',
      properties: ['openDirectory']
    })
    const path = chosen.filePaths[0]
    if (chosen.canceled || path === undefined) return { ok: true, value: null }
    if (link.pid !== engine) return lost()
    return link.request<Project>('project.add', { path, ...(area !== undefined && { area }) })
  })
  handle(channels.removeProject, invalid, (id) =>
    isString(id) ? voided(link.request('project.remove', { id })) : invalid
  )
  handle(channels.setArea, invalid, (change) => {
    const { name, previous, projects } = (change ?? {}) as Record<string, unknown>
    if (!isString(name) || !isStrings(projects) || (previous !== undefined && !isString(previous))) return invalid
    return voided(link.request('area.set', { name, ...(previous !== undefined && { previous }), projects }))
  })
  handle(channels.createSession, invalid, (params) => {
    const { projectId, kind, cols, rows, resume, title } = (params ?? {}) as Record<string, unknown>
    if (!isString(projectId) || !isKind(kind) || !isSize(cols) || !isSize(rows)) return invalid
    if ((resume !== undefined && !isString(resume)) || (title !== undefined && !isString(title))) return invalid
    return link.request('session.create', {
      projectId,
      kind,
      cols,
      rows,
      ...(resume !== undefined && { resume }),
      ...(title !== undefined && { title })
    })
  })
  handle(channels.conversations, invalid, async () => {
    const state = await link.state()
    return state.ok ? { ok: true, value: await deps.conversations.list(state.value.projects) } : state
  })
  handle(channels.renameSession, invalid, (id, title) =>
    isId(id) && isString(title) ? link.request('session.rename', { id, title }) : invalid
  )
  handle(channels.colorSession, invalid, (id, color) =>
    isId(id) && isColor(color) ? link.request('session.color', { id, color }) : invalid
  )
  handle(channels.closeSession, invalid, (id) => (isId(id) ? voided(link.request('session.close', { id })) : invalid))
  handle(channels.addService, invalid, (params) => {
    const { projectId, name, command, ...rest } = (params ?? {}) as Record<string, unknown>
    const place = placeOf(rest)
    if (!isString(projectId) || !isString(name) || !isString(command) || !place) return invalid
    return link.request<Service>('service.add', { projectId, name, command, ...place })
  })
  handle(channels.updateService, invalid, (params) => {
    const { id, name, command, ...rest } = (params ?? {}) as Record<string, unknown>
    const place = placeOf(rest)
    if (!isString(id) || !isString(name) || !isString(command) || !place) return invalid
    return link.request<Service>('service.update', { id, name, command, ...place })
  })
  handle(channels.removeService, invalid, (id) =>
    isString(id) ? voided(link.request('service.remove', { id })) : invalid
  )
  for (const [channel, method] of [
    [channels.startService, 'service.start'],
    [channels.restartService, 'service.restart'],
    [channels.openContainerLogs, 'container.logs']
  ] as const) {
    handle(channel, invalid, (params) => {
      const { id, cols, rows } = (params ?? {}) as Record<string, unknown>
      return isString(id) && isSize(cols) && isSize(rows) ? link.request(method, { id, cols, rows }) : invalid
    })
  }
  handle(channels.stopService, invalid, (id) => (isString(id) ? voided(link.request('service.stop', { id })) : invalid))
  for (const [channel, method] of [
    [channels.startContainer, 'container.start'],
    [channels.stopContainer, 'container.stop'],
    [channels.restartContainer, 'container.restart'],
    [channels.removeEnvironment, 'environment.remove'],
    [channels.startEnvironment, 'environment.start'],
    [channels.stopEnvironment, 'environment.stop'],
    [channels.stopDetected, 'detected.stop']
  ] as const) {
    handle(channel, invalid, (id) => (isString(id) ? voided(link.request(method, { id })) : invalid))
  }
  handle(channels.listContainers, invalid, async (): Promise<Result<Container[]>> => {
    const listed = await link.request<{ containers: Container[] }>('container.list', {})
    return listed.ok ? { ok: true, value: listed.value.containers } : listed
  })
  handle(channels.setEnvironment, invalid, (change) => {
    const { id, name, items } = (change ?? {}) as Record<string, unknown>
    if ((id !== undefined && !isString(id)) || !isString(name) || !Array.isArray(items)) return invalid
    const known = items.map(itemOf)
    if (known.includes(undefined)) return invalid
    return link.request<Environment>('environment.set', { ...(id !== undefined && { id }), name, items: known })
  })
  handle(channels.answerRequest, invalid, (id, accept, revision) =>
    isString(id) && typeof accept === 'boolean' && isString(revision)
      ? voided(link.request('request.answer', { id, accept, revision }))
      : invalid
  )
  handle(channels.adoptDetected, invalid, (params) => {
    const { id, name, command, folder, port } = (params ?? {}) as Record<string, unknown>
    if (!isString(id) || !isString(name) || !isString(command) || !isString(folder)) return invalid
    if (port !== null && !isSize(port)) return invalid
    return link.request<Service>('detected.adopt', { id, name, command, folder, port })
  })
  handle(channels.watchMonitor, invalid, (on) =>
    typeof on === 'boolean' ? voided(link.watchMonitor(on)) : invalid
  )
  handle(channels.setSettings, invalid, (settings) => {
    const { codexOwnProcess, autoServices } = (settings ?? {}) as Record<string, unknown>
    if (typeof codexOwnProcess !== 'boolean') return invalid
    // Left out, the engine keeps what it has, or does not know it.
    if (autoServices === undefined) return link.request<Settings>('settings.set', { codexOwnProcess })
    if (typeof autoServices !== 'boolean') return invalid
    return link.request<Settings>('settings.set', { codexOwnProcess, autoServices })
  })
  handle(channels.pluginStates, invalid, async () => ({ ok: true, value: await deps.plugins.states() }))
  handle(channels.installPlugin, invalid, (name) => (isPlugin(name) ? deps.plugins.install(name) : invalid))
  handle(channels.removePlugin, invalid, (name) => (isPlugin(name) ? deps.plugins.remove(name) : invalid))
  handle(channels.codexLimits, invalid, () => ({ ok: true, value: deps.codexLimits.current }))
  handle(channels.attach, invalid, (id) => (isId(id) ? link.attach(id) : invalid))

  on(channels.refreshCodexLimits, () => deps.codexLimits.refreshInSight())
  on(channels.detach, (id) => {
    if (isId(id)) link.detach(id)
  })
  on(channels.openedSession, (id) => {
    if (isId(id)) deps.notifications.opened(id)
  })
  on(channels.seen, (id) => {
    if (isId(id)) link.seen(id)
  })
  on(channels.resize, (id, cols, rows) => {
    if (isId(id) && isSize(cols) && isSize(rows)) link.resize(id, cols, rows)
  })
  on(channels.ack, (id, offset) => {
    if (isId(id) && isInteger(offset, 0, Number.MAX_SAFE_INTEGER)) link.ack(id, offset)
  })
  on(channels.input, (id, data) => {
    if (isId(id) && (isString(data) || data instanceof Uint8Array)) link.input(id, Buffer.from(data))
  })

  handle(channels.loadLayout, null, () => loadLayout(dataDir))
  on(channels.saveLayout, (layout) => {
    if (!isLayout(layout)) return
    try {
      saveLayout(dataDir, layout)
    } catch (error) {
      console.error('Não foi possível salvar o layout:', error)
    }
  })

  handle(channels.paste, '', async () => {
    try {
      return await deps.clipboard.readText()
    } catch (error) {
      console.error('Não foi possível colar:', error)
      return ''
    }
  })
  on(channels.copy, async (text) => {
    if (!isString(text)) return
    try {
      await deps.clipboard.writeText(text)
    } catch (error) {
      console.error('Não foi possível copiar:', error)
    }
  })
  on(channels.openLink, (url) => {
    if (!isString(url) || !URL.canParse(url)) return
    const { protocol, href } = new URL(url)
    if (protocol === 'http:' || protocol === 'https:') {
      deps.shell.openExternal(href).catch((error) => console.error('Não foi possível abrir o link:', error))
    }
  })
}
