import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { channels } from '../shared/api'
import type { DaemonLink } from './daemon-link'
import { type IpcDependencies, registerIpc } from './ipc'

type Listener = (event: unknown, ...args: unknown[]) => unknown

describe('ipc', () => {
  let dir: string
  let handlers: Map<string, Listener>
  let calls: unknown[][]
  let chosen: string[]
  let clipboard: { readText(): Promise<string>; writeText(text: string): Promise<void> }
  let currentLink: { pid: number | undefined }

  const update = { available: true, failure: null }
  const limits = { status: 'failed', limits: null }
  const states = { claude: 'active', codex: 'absent' }
  const mainFrame = {}
  const webContents = { mainFrame }
  const window = { webContents }
  const fromPage = { sender: webContents, senderFrame: mainFrame }
  const fromSubframe = { sender: webContents, senderFrame: {} }
  const fromElsewhere = { sender: { mainFrame }, senderFrame: mainFrame }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'termo-ipc-'))
    handlers = new Map()
    calls = []
    chosen = ['/work']
    const record =
      (name: string, result: unknown = undefined) =>
      (...args: unknown[]) => {
        calls.push([name, ...args])
        return result
      }
    const ok = Promise.resolve({ ok: true, value: {} })
    currentLink = {
      pid: 1,
      status: 'connected',
      state: record('state', ok),
      request: record('request', ok),
      attach: record('attach', ok),
      detach: record('detach'),
      seen: record('seen'),
      resize: record('resize'),
      ack: record('ack'),
      input: record('input'),
      watchMonitor: record('watchMonitor', ok),
      connect: record('connect', ok)
    } as unknown as DaemonLink
    const register = (channel: string, listener: Listener) => void handlers.set(channel, listener)
    clipboard = { readText: async () => 'clip', writeText: async (text) => void calls.push(['copy', text]) }
    registerIpc({
      ipcMain: { handle: register, on: register },
      window: () => window,
      link: currentLink as DaemonLink,
      notifications: { requestedSession: record('requestedSession', 7), opened: record('opened') },
      updater: { state: update, update: record('update', ok) },
      plugins: { states: record('states', states), install: record('install', ok), remove: record('remove', ok) },
      codexLimits: { current: limits, refreshInSight: record('refreshLimits') },
      conversations: { list: async (projects: unknown) => [{ of: projects }] },
      dataDir: dir,
      dialog: { showOpenDialog: async () => ({ canceled: chosen.length === 0, filePaths: chosen }) },
      shell: { openExternal: async (url: string) => void calls.push(['open', url]) },
      clipboard
    } as unknown as IpcDependencies)
  })

  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  const invoke = (channel: string, ...args: unknown[]) => handlers.get(channel)!(fromPage, ...args)

  it('opens only http and https links', () => {
    for (const url of ['file:///etc/passwd', 'javascript:alert(1)', 'data:text/html,x', 'not a url', 3, undefined]) {
      invoke(channels.openLink, url)
    }
    expect(calls).toEqual([])
    invoke(channels.openLink, 'https://example.com/a b')
    invoke(channels.openLink, 'HTTP://example.com')
    expect(calls).toEqual([
      ['open', 'https://example.com/a%20b'],
      ['open', 'http://example.com/']
    ])
  })

  it.each([fromSubframe, fromElsewhere, { sender: webContents, senderFrame: null }])(
    'refuses a sender that is not the main frame of the window',
    async (event) => {
      for (const [channel, handler] of handlers) {
        const answer = await handler(event, 1, 'https://example.com', 1)
        if (channel === channels.loadLayout || channel === channels.updateState) expect(answer).toBeNull()
        else if (channel === channels.paste) expect(answer).toBe('')
        else if (answer !== undefined && channel !== channels.connectionStatus) {
          expect(answer).toMatchObject({ ok: false, code: 'invalid_params' })
        }
      }
      expect(calls).toEqual([])
    }
  )

  it.each([
    [channels.update, []],
    [channels.update, ['true']],
    [channels.removeProject, [1]],
    [channels.addProject, [1]],
    [channels.addProject, [null]],
    [channels.setArea, []],
    [channels.setArea, [{ name: 1, projects: [] }]],
    [channels.setArea, [{ name: 'x' }]],
    [channels.setArea, [{ name: 'x', projects: 'p' }]],
    [channels.setArea, [{ name: 'x', projects: ['p', 1] }]],
    [channels.setArea, [{ name: 'x', previous: null, projects: [] }]],
    [channels.createSession, [null]],
    [channels.createSession, [{ projectId: 'p', kind: 'claude', cols: 80, rows: 24, resume: 1 }]],
    [channels.createSession, [{ projectId: 'p', kind: 'claude', cols: 80, rows: 24, title: null }]],
    [channels.createSession, [{ projectId: 'p', kind: 'vim', cols: 80, rows: 24 }]],
    [channels.createSession, [{ projectId: 'p', kind: 'shell', cols: 0, rows: 24 }]],
    [channels.renameSession, [1, 2]],
    [channels.colorSession, [1, '#fff']],
    [channels.colorSession, [1]],
    [channels.closeSession, ['1']],
    [channels.attach, [-1]],
    [channels.setSettings, [null]],
    [channels.setSettings, [{}]],
    [channels.setSettings, [{ codexOwnProcess: 1 }]],
    [channels.setSettings, [{ autoServices: true }]],
    [channels.setSettings, [{ codexOwnProcess: true, autoServices: 1 }]],
    [channels.startContainer, []],
    [channels.stopContainer, [1]],
    [channels.restartContainer, [['a/b/1']]],
    [channels.openContainerLogs, [{ id: 1, cols: 80, rows: 24 }]],
    [channels.openContainerLogs, [{ id: 'a/b/1', cols: 0, rows: 24 }]],
    [channels.addService, [{ projectId: 'p', name: 'a', command: 'b', folder: 1 }]],
    [channels.addService, [{ projectId: 'p', name: 'a', command: 'b', port: 0 }]],
    [channels.updateService, [{ id: 's', name: 'a', command: 'b', port: '80' }]],
    [channels.updateService, [{ id: 's', name: 'a', command: 'b', port: 65536 }]],
    [channels.startEnvironment, [1]],
    [channels.stopEnvironment, []],
    [channels.removeEnvironment, [null]],
    [channels.setEnvironment, [{ name: 'a' }]],
    [channels.setEnvironment, [{ id: 1, name: 'a', items: [] }]],
    [channels.setEnvironment, [{ name: 'a', items: [null] }]],
    [channels.setEnvironment, [{ name: 'a', items: [{ key: 'x', needs: [], type: 'service' }] }]],
    [channels.setEnvironment, [{ name: 'a', items: [{ key: 'x', type: 'service', serviceId: 's' }] }]],
    [channels.setEnvironment, [{ name: 'a', items: [{ key: 'x', needs: [], type: 'container', folder: '/a', service: 's' }] }]],
    [channels.installPlugin, []],
    [channels.installPlugin, ['shell']],
    [channels.installPlugin, ['claude-services']],
    [channels.removePlugin, ['Claude']],
    [channels.removePlugin, [['codex']]],
    [channels.createSession, [{ projectId: 'p', kind: 'service', cols: 80, rows: 24 }]],
    [channels.addService, []],
    [channels.addService, [{ projectId: 'p', name: 'api' }]],
    [channels.addService, [{ projectId: 'p', name: 1, command: 'x' }]],
    [channels.updateService, [{ name: 'api', command: 'x' }]],
    [channels.updateService, [{ id: 's', name: 'api', command: ['x'] }]],
    [channels.removeService, [1]],
    [channels.startService, ['s']],
    [channels.startService, [{ id: 's', cols: 80 }]],
    [channels.restartService, [{ id: 's', cols: 80, rows: 0 }]],
    [channels.restartService, [{ id: 1, cols: 80, rows: 24 }]],
    [channels.stopService, []],
    [channels.watchMonitor, []],
    [channels.watchMonitor, ['true']]
  ])('answers invalid_params to %s with %j', async (channel, args) => {
    await expect(Promise.resolve(invoke(channel, ...args))).resolves.toMatchObject({ ok: false, code: 'invalid_params' })
    expect(calls).toEqual([])
  })

  it('ignores bad fire-and-forget calls', () => {
    invoke(channels.resize, 1, 80.5, 24)
    invoke(channels.resize, 1, 80, 70000)
    invoke(channels.detach, '1')
    invoke(channels.seen, -1)
    invoke(channels.ack, 1, -1)
    invoke(channels.input, 1, 5)
    invoke(channels.copy, 5)
    invoke(channels.saveLayout, { version: 2 })
    expect(calls).toEqual([])
    expect(invoke(channels.loadLayout)).toBeNull()
  })

  it('lists the conversations of the projects that the engine has', async () => {
    const projects = [{ id: 'p', path: '/work' }]
    Object.assign(currentLink, { state: async () => ({ ok: true, value: { projects } }) })
    expect(await invoke(channels.conversations)).toEqual({ ok: true, value: [{ of: projects }] })
    const lost = { ok: false, code: 'connection_lost', message: 'x' }
    Object.assign(currentLink, { state: async () => lost })
    expect(await invoke(channels.conversations)).toEqual(lost)
  })

  it('forwards good calls, with input as bytes', async () => {
    invoke(channels.resize, 1, 80, 24)
    invoke(channels.ack, 1, 2 ** 40)
    invoke(channels.input, 1, 'é')
    invoke(channels.input, 1, new Uint8Array([3]))
    await invoke(channels.createSession, { projectId: 'p', kind: 'codex', cols: 80, rows: 24, extra: 1 })
    await invoke(channels.removeProject, 'p')
    expect(calls).toEqual([
      ['resize', 1, 80, 24],
      ['ack', 1, 2 ** 40],
      ['input', 1, Buffer.from('é')],
      ['input', 1, Buffer.from([3])],
      ['request', 'session.create', { projectId: 'p', kind: 'codex', cols: 80, rows: 24 }],
      ['request', 'project.remove', { id: 'p' }]
    ])
  })

  it('forwards what was seen, and gives the session asked for in a notification', () => {
    invoke(channels.seen, 3)
    expect(invoke(channels.requestedSession)).toBe(7)
    invoke(channels.openedSession, 7)
    invoke(channels.openedSession, 'x')
    expect(calls).toEqual([['seen', 3], ['requestedSession'], ['opened', 7]])
  })

  it('forwards what is for the agents and the settings, and nothing else with it', async () => {
    await expect(invoke(channels.pluginStates)).resolves.toEqual({ ok: true, value: states })
    await invoke(channels.installPlugin, 'claude', 'x')
    await invoke(channels.removePlugin, 'codex')
    await invoke(channels.installPlugin, 'codex-services')
    await invoke(channels.setSettings, { codexOwnProcess: false, extra: 1 })
    await invoke(channels.setSettings, { codexOwnProcess: false, autoServices: true, extra: 1 })
    expect(calls).toEqual([
      ['states'],
      ['install', 'claude'],
      ['remove', 'codex'],
      ['install', 'codex-services'],
      ['request', 'settings.set', { codexOwnProcess: false }],
      ['request', 'settings.set', { codexOwnProcess: false, autoServices: true }]
    ])
  })

  it('forwards what is for the services, and nothing else with it', async () => {
    const size = { cols: 80, rows: 24 }
    await invoke(channels.addService, { projectId: 'p', name: 'api', command: 'npm run dev', extra: 1 })
    await invoke(channels.updateService, { id: 's', name: 'api', command: 'npm start', extra: 1 })
    await invoke(channels.startService, { id: 's', ...size, extra: 1 })
    await invoke(channels.restartService, { id: 's', ...size })
    await invoke(channels.stopService, 's')
    await invoke(channels.removeService, 's')
    await invoke(channels.watchMonitor, true)
    expect(calls).toEqual([
      ['request', 'service.add', { projectId: 'p', name: 'api', command: 'npm run dev' }],
      ['request', 'service.update', { id: 's', name: 'api', command: 'npm start' }],
      ['request', 'service.start', { id: 's', ...size }],
      ['request', 'service.restart', { id: 's', ...size }],
      ['request', 'service.stop', { id: 's' }],
      ['request', 'service.remove', { id: 's' }],
      ['watchMonitor', true]
    ])
  })

  it('forwards what is for the containers, and nothing else with it', async () => {
    const logs = { id: 'infra/db/1', cols: 80, rows: 24 }
    await expect(invoke(channels.startContainer, logs.id, 'x')).resolves.toEqual({ ok: true, value: undefined })
    await invoke(channels.stopContainer, logs.id)
    await invoke(channels.restartContainer, logs.id)
    await invoke(channels.openContainerLogs, { ...logs, extra: 1 })
    expect(calls).toEqual([
      ['request', 'container.start', { id: logs.id }],
      ['request', 'container.stop', { id: logs.id }],
      ['request', 'container.restart', { id: logs.id }],
      ['request', 'container.logs', logs]
    ])
  })

  it('forwards the folder and the port of a service only if they were given', async () => {
    await invoke(channels.addService, { projectId: 'p', name: 'a', command: 'b', folder: 'web', port: 3000 })
    await invoke(channels.updateService, { id: 's', name: 'a', command: 'b', folder: '', port: null })
    expect(calls).toEqual([
      ['request', 'service.add', { projectId: 'p', name: 'a', command: 'b', folder: 'web', port: 3000 }],
      ['request', 'service.update', { id: 's', name: 'a', command: 'b', folder: '', port: null }]
    ])
  })

  it('forwards what is for the environments, and nothing else with it', async () => {
    const service = { key: 'api', needs: ['db'], type: 'service', serviceId: 's' }
    const db = { key: 'db', needs: [], type: 'container', folder: '/a', files: [], service: 'db' }
    await invoke(channels.setEnvironment, { name: 'Loja', items: [{ ...service, folder: '/x' }, { ...db, extra: 1 }], extra: 1 })
    await invoke(channels.setEnvironment, { id: 'e', name: 'Loja', items: [] })
    await invoke(channels.startEnvironment, 'e')
    await invoke(channels.stopEnvironment, 'e')
    await invoke(channels.removeEnvironment, 'e')
    expect(calls).toEqual([
      ['request', 'environment.set', { name: 'Loja', items: [service, db] }],
      ['request', 'environment.set', { id: 'e', name: 'Loja', items: [] }],
      ['request', 'environment.start', { id: 'e' }],
      ['request', 'environment.stop', { id: 'e' }],
      ['request', 'environment.remove', { id: 'e' }]
    ])
  })

  it('forwards the answer to a request of an agent, and what is done with the servers that they left', async () => {
    const place = { name: 'web', command: 'npm run dev', folder: '/a/web' }
    await invoke(channels.answerRequest, 'r', true, 'seen')
    await invoke(channels.answerRequest, 'r', false, 'seen')
    await invoke(channels.stopDetected, 'd')
    await invoke(channels.adoptDetected, { id: 'd', ...place, port: 3000, extra: 1 })
    await invoke(channels.adoptDetected, { id: 'd', ...place, port: null })
    expect(calls).toEqual([
      ['request', 'request.answer', { id: 'r', accept: true, revision: 'seen' }],
      ['request', 'request.answer', { id: 'r', accept: false, revision: 'seen' }],
      ['request', 'detected.stop', { id: 'd' }],
      ['request', 'detected.adopt', { id: 'd', ...place, port: 3000 }],
      ['request', 'detected.adopt', { id: 'd', ...place, port: null }]
    ])
    calls.length = 0
    for (const [channel, ...args] of [
      [channels.answerRequest, 'r'],
      [channels.answerRequest, 'r', 1, 'seen'],
      [channels.answerRequest, 1, true, 'seen'],
      [channels.answerRequest, 'r', true],
      [channels.answerRequest, 'r', true, 1],
      [channels.answerRequest, 'r', true, null],
      [channels.stopDetected, 1],
      [channels.adoptDetected],
      [channels.adoptDetected, { id: 'd', ...place }],
      [channels.adoptDetected, { id: 'd', ...place, port: 0 }],
      [channels.adoptDetected, { id: 'd', name: 'web', command: 'x', port: null }]
    ] as const) {
      expect(await invoke(channel, ...args)).toMatchObject({ ok: false, code: 'invalid_params' })
    }
    expect(calls).toEqual([])
  })

  it('gives the limits of Codex that are known, and asks for new ones', async () => {
    expect(await invoke(channels.codexLimits)).toEqual({ ok: true, value: limits })
    expect(calls).toEqual([])
    invoke(channels.refreshCodexLimits)
    expect(calls).toEqual([['refreshLimits']])
  })

  it('copies, pastes and keeps the layout', async () => {
    invoke(channels.copy, 'x')
    await expect(invoke(channels.paste)).resolves.toBe('clip')
    const layout = { version: 1, projectId: null, open: [], panes: {}, split: 0.5 }
    invoke(channels.saveLayout, layout)
    expect(invoke(channels.loadLayout)).toEqual(layout)
    expect(calls).toEqual([['copy', 'x']])
  })

  it('logs a clipboard that fails, and pastes nothing', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const denied = new Error('denied')
      clipboard.readText = () => Promise.reject(denied)
      clipboard.writeText = () => Promise.reject(denied)
      invoke(channels.copy, 'x')
      await expect(invoke(channels.paste)).resolves.toBe('')
      expect(log.mock.calls).toEqual([
        ['Não foi possível copiar:', denied],
        ['Não foi possível colar:', denied]
      ])
    } finally {
      log.mockRestore()
    }
  })

  it('adds the folder chosen, or nothing if the picker is cancelled', async () => {
    await invoke(channels.addProject)
    await invoke(channels.addProject, 'Pessoal')
    chosen = []
    await expect(invoke(channels.addProject)).resolves.toEqual({ ok: true, value: null })
    expect(calls).toEqual([
      ['request', 'project.add', { path: '/work' }],
      ['request', 'project.add', { path: '/work', area: 'Pessoal' }]
    ])
  })

  it('changes areas, with the name they had only if there is one', async () => {
    await expect(invoke(channels.setArea, { name: 'x', projects: ['p'], extra: 1 })).resolves.toEqual({
      ok: true,
      value: undefined
    })
    await invoke(channels.setArea, { name: 'y', previous: 'x', projects: [] })
    expect(calls).toEqual([
      ['request', 'area.set', { name: 'x', projects: ['p'] }],
      ['request', 'area.set', { name: 'y', previous: 'x', projects: [] }]
    ])
  })

  it('does not add to another engine than the one the picker was opened for', async () => {
    const answer = invoke(channels.addProject)
    currentLink.pid = 2
    await expect(answer).resolves.toMatchObject({ ok: false, code: 'connection_lost' })
    currentLink.pid = undefined
    await expect(invoke(channels.addProject)).resolves.toMatchObject({ ok: false, code: 'connection_lost' })
    expect(calls).toEqual([])
  })
})
