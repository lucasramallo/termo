// A `window.termo` with the engine in memory. Like the real one, it sends the
// events of a request before the reply.

import type {
  AdoptedServer,
  Agent,
  AgentLimits,
  AgentName,
  Color,
  AgentStatus,
  AreaChange,
  CodexLimits,
  ConnectionStatus,
  Container,
  Conversation,
  DaemonEvent,
  Detected,
  EngineSnapshot,
  Environment,
  EnvironmentChange,
  EnvironmentItem,
  EnvironmentProgress,
  ItemProgress,
  Layout,
  PluginName,
  PluginState,
  Project,
  Replay,
  RequestedItem,
  Result,
  Service,
  ServiceRequest,
  Session,
  Settings,
  TermoApi,
  UpdateState
} from '../../../shared/api'

const ok = <T>(value: T): Result<T> => ({ ok: true, value })
const failed = (message: string, code = 'test'): Result<never> => ({ ok: false, code, message })

/** Without an area, it is of an engine from before there were areas. */

export const project = (id: string, path = `/work/${id}`, area?: string | null): Project => ({
  id,
  name: path.split('/').at(-1)!,
  path,
  color: '#4f9dff',
  ...(area !== undefined && { area })
})

export const service = (id: string, projectId: string, more: Partial<Service> = {}): Service => ({
  id,
  projectId,
  name: id,
  command: `npm run ${id}`,
  ...more
})

/** One that runs, of the Compose project `infra`. */
export const container = (service: string, projectId: string | null, more: Partial<Container> = {}): Container => ({
  id: `infra/${service}/1`,
  projectId,
  composeProject: 'infra',
  service,
  folder: `/work/${projectId}`,
  files: [`/work/${projectId}/compose.yaml`],
  state: 'running',
  health: null,
  exitCode: null,
  ports: [],
  ...more
})

/** The item of a service, with its id as the key. */
export const serviceItem = (serviceId: string, ...needs: string[]): EnvironmentItem => ({
  key: serviceId,
  needs,
  type: 'service',
  serviceId
})

/** That of a container as `container` makes them. */
export const containerItem = (
  service: string,
  projectId: string,
  ...needs: string[]
): EnvironmentItem & { type: 'container' } => ({
  key: service,
  needs,
  type: 'container',
  folder: `/work/${projectId}`,
  files: [`/work/${projectId}/compose.yaml`],
  service
})

export const environment = (id: string, items: EnvironmentItem[], name = id): Environment => ({ id, name, items })

/** What an agent asks for: by default, a new service at the root of its project. */
export const requestedItem = (name: string, more: Partial<RequestedItem> = {}): RequestedItem => ({
  type: 'service',
  name,
  folder: '/work/loja',
  command: `npm run ${name}`,
  port: null,
  files: [],
  needs: [],
  change: 'new',
  restarts: false,
  ...more
})

export const serviceRequest = (
  id: string,
  sessionId: number,
  items: RequestedItem[],
  more: Partial<ServiceRequest> = {}
): ServiceRequest => ({
  id,
  sessionId,
  agent: 'claude',
  environment: null,
  environmentChange: null,
  items,
  others: [],
  newProjects: [],
  revision: 'one',
  ...more
})

/** A server that Claude Code left running in the session 1. */
export const detected = (id: string, projectId: string, more: Partial<Detected> = {}): Detected => ({
  id,
  sessionId: 1,
  agent: 'claude',
  projectId,
  name: id,
  command: `node ${id}.js`,
  title: `node ${id}.js`,
  folder: `/work/${projectId}`,
  ports: [],
  stopping: false,
  ...more
})

/** One for each name, in its area. */
export const projectsIn = (areas: Record<string, string | null>): Project[] =>
  Object.entries(areas).map(([id, area]) => project(id, undefined, area))

export const session = (id: number, projectId: string, more: Partial<Session> = {}): Session => ({
  id,
  projectId,
  kind: 'shell',
  title: `sessão ${id}`,
  cwd: `/work/${projectId}`,
  status: 'running',
  exitCode: null,
  cols: 80,
  rows: 24,
  createdAt: id,
  ...more
})

/** The session of a service. */
export const serviceSession = (id: number, of: Service, more: Partial<Session> = {}): Session =>
  session(id, of.projectId, { kind: 'service', title: of.name, serviceId: of.id, stopping: false, stopped: false, ...more })

/** What a session has with an agent in it. */
export const withAgent = (status: AgentStatus, more: Partial<Agent> = {}): Pick<Session, 'agent'> => ({
  agent: { name: 'claude', status, since: 1, detail: null, ...more }
})

export class FakeTermo implements TermoApi {
  platform: TermoApi['platform'] = 'linux'
  projects: Project[] = []
  sessions: Session[] = []
  layout: Layout | null = null
  /** Without them, it is an engine from before the update. */
  settings: Settings | undefined
  /** Without them, it is one from before there were services. */
  services: Service[] | undefined
  /** Without them, it is one from before there were containers. */
  containers: Container[] | undefined
  /** Without them, it is one from before there were environments. */
  environments: Environment[] | undefined
  environmentProgress: EnvironmentProgress[] = []
  /** Without them, it is one from before agents could ask, as with what was detected. */
  requests: ServiceRequest[] | undefined
  detected: Detected[] | undefined
  /** What Compose has, also with the setting off. */
  composed: Container[] = []
  /** The sessions with their logs, which the state does not have. */
  logs: Session[] = []
  /** Those of Claude Code. Without them, it is one from before there were limits. */
  limits: AgentLimits[] | undefined
  /** What a start or a stop waits for, as those of a real engine do. */
  held: Promise<void> | undefined
  /** What asking for them answers. */
  plugins: Record<AgentName, PluginState> = { claude: 'absent', codex: 'absent' }
  codexServices: PluginState = 'absent'
  codex: CodexLimits = { status: 'unread', limits: null }
  status: ConnectionStatus = 'connected'
  /** Undefined for an engine that cannot resume. */
  conversationList: Conversation[] | undefined
  /** What the folder picker gives. */
  picked: Project | null = null
  /** What an attach answers. */
  replay: Replay = { replayStart: 0, replayEnd: 0 }
  clipboard = ''
  /** Message that the next requests answer with, by name. */
  readonly errors: Partial<Record<keyof TermoApi, string>> = {}
  /** The code of those, if it matters. */
  readonly codes: Partial<Record<keyof TermoApi, string>> = {}
  /** Every request made, by name and arguments. */
  readonly calls: [keyof TermoApi, ...unknown[]][] = []
  readonly saved: Layout[] = []

  private updateState: UpdateState = { available: false, failure: null }
  private readonly updateListeners = new Set<(state: UpdateState) => void>()
  private readonly eventListeners = new Set<(e: DaemonEvent) => void>()
  readonly outputListeners = new Set<(id: number, offset: number, data: Uint8Array) => void>()
  private readonly openListeners = new Set<(id: number) => void>()
  private readonly activeListeners = new Set<(agent: AgentName) => void>()
  private readonly limitListeners = new Set<(limits: CodexLimits) => void>()
  private readonly statusListeners = new Set<(s: ConnectionStatus) => void>()

  called(name: keyof TermoApi): unknown[][] {
    return this.calls.filter(([called]) => called === name).map(([, ...args]) => args)
  }

  emit(event: DaemonEvent): void {
    for (const listener of this.eventListeners) listener(event)
  }

  setStatus(status: ConnectionStatus): void {
    this.status = status
    for (const listener of this.statusListeners) listener(status)
  }

  /** As when the engine dies: a new one knows the projects, but no session. */
  crash(): void {
    this.sessions = []
    this.logs = []
    this.setStatus('lost')
  }

  private async answer<T>(name: keyof TermoApi, args: unknown[], run: () => T): Promise<Result<T>> {
    this.calls.push([name, ...args])
    const message = this.errors[name]
    return message === undefined ? ok(run()) : failed(message, this.codes[name])
  }

  state() {
    return this.answer(
      'state',
      [],
      (): EngineSnapshot => ({
        projects: [...this.projects],
        sessions: [...this.sessions],
        ...(this.settings && { settings: this.settings }),
        ...(this.services && { services: [...this.services] }),
        ...(this.containers && { containers: [...this.containers] }),
        ...(this.limits && { limits: [...this.limits] }),
        ...(this.environments && {
          environments: [...this.environments],
          environmentProgress: [...this.environmentProgress]
        }),
        ...(this.requests && { requests: [...this.requests] }),
        ...(this.detected && { detected: [...this.detected] }),
        ...(this.conversationList && { canResume: true })
      })
    )
  }

  addProject(area?: string) {
    return this.answer('addProject', area === undefined ? [] : [area], () => {
      const existing = this.projects.find(({ id }) => id === this.picked?.id)
      if (existing || !this.picked) return existing ?? null
      const added = area === undefined ? this.picked : { ...this.picked, area }
      this.projects.push(added)
      this.emit({ event: 'project.added', data: added })
      return added
    })
  }

  setArea(change: AreaChange) {
    return this.answer('setArea', [change], () => this.changeArea(change))
  }

  /** What the engine does, also when it was another window that asked. */
  changeArea({ name, previous, projects: members }: AreaChange): void {
    const own = previous ?? name
    this.projects = this.projects.map((project) => {
      if (members.includes(project.id)) return { ...project, area: name }
      return project.area === own ? { ...project, area: null } : project
    })
    this.emit({ event: 'projects.updated', data: { projects: [...this.projects] } })
  }

  removeProject(id: string) {
    return this.answer('removeProject', [id], () => {
      for (const { id: ended } of this.sessions.filter(({ projectId }) => projectId === id)) this.drop(ended)
      if (this.services?.some(({ projectId }) => projectId === id)) {
        this.changeServices(this.services.filter(({ projectId }) => projectId !== id))
      }
      this.projects = this.projects.filter((project) => project.id !== id)
      this.emit({ event: 'project.removed', data: { id } })
    })
  }

  createSession(params: Parameters<TermoApi['createSession']>[0]) {
    return this.answer('createSession', [params], () => {
      const { projectId, kind, title = kind, resume } = params
      const id = Math.max(0, ...this.sessions.map((other) => other.id)) + 1
      const created = session(id, projectId, { kind, title, ...(resume !== undefined && { conversation: resume }) })
      this.sessions.push(created)
      this.emit({ event: 'session.created', data: created })
      return created
    })
  }

  conversations() {
    return this.answer('conversations', [], () => [...(this.conversationList ?? [])])
  }

  renameSession(id: number, title: string) {
    return this.answer('renameSession', [id, title], () => this.update(id, { title }))
  }

  colorSession(id: number, color: Color | null) {
    return this.answer('colorSession', [id, color], () => this.update(id, { color }))
  }

  closeSession(id: number) {
    return this.answer('closeSession', [id], () => (this.logOf(id) ? this.closeLog(id) : this.drop(id)))
  }

  addService(params: Parameters<TermoApi['addService']>[0]) {
    return this.answer('addService', [params], () => {
      const added: Service = { id: `service-${(this.services?.length ?? 0) + 1}`, ...params }
      this.changeServices([...(this.services ?? []), added])
      return added
    })
  }

  updateService(params: Parameters<TermoApi['updateService']>[0]) {
    return this.answer('updateService', [params], () => {
      const changed = { ...this.services!.find(({ id }) => id === params.id)!, ...params }
      this.changeServices(this.services!.map((service) => (service.id === params.id ? changed : service)))
      const session = this.sessionOf(params.id)
      if (session) this.update(session.id, { title: params.name })
      return changed
    })
  }

  removeService(id: string) {
    return this.answer('removeService', [id], () => {
      const session = this.sessionOf(id)
      if (session) this.drop(session.id)
      this.changeServices(this.services!.filter((service) => service.id !== id))
    })
  }

  startService(params: Parameters<TermoApi['startService']>[0]) {
    return this.launch('startService', params)
  }

  restartService(params: Parameters<TermoApi['restartService']>[0]) {
    return this.launch('restartService', params)
  }

  /** It goes on until `end`. */
  stopService(id: string) {
    return this.answer('stopService', [id], () => {
      const session = this.sessionOf(id)
      if (session?.status === 'running') this.update(session.id, { stopping: true })
    })
  }

  /** What it does to the container is up to the test. */
  startContainer(id: string) {
    return this.act('startContainer', id)
  }

  stopContainer(id: string) {
    return this.act('stopContainer', id)
  }

  restartContainer(id: string) {
    return this.act('restartContainer', id)
  }

  private async act(name: 'startContainer' | 'stopContainer' | 'restartContainer', id: string): Promise<Result<void>> {
    const { held } = this
    const answer = this.answer(name, [id], () => undefined)
    await held
    return answer
  }

  changeContainer(id: string, change: Partial<Container>): void {
    this.setContainers(this.containers!.map((one) => (one.id === id ? { ...one, ...change } : one)))
  }

  setContainers(containers: Container[]): void {
    this.containers = containers
    this.emit({ event: 'containers.updated', data: { containers } })
  }

  async listContainers() {
    const { held } = this
    const answer = await this.answer('listContainers', [], () => this.composed)
    await held
    return answer
  }

  setEnvironment(change: EnvironmentChange) {
    return this.answer('setEnvironment', [change], () => {
      const { id = `environment-${(this.environments?.length ?? 0) + 1}`, name, items } = change
      const changed: Environment = { id, name, items }
      const others = this.environments ?? []
      const known = others.some((each) => each.id === id)
      this.changeEnvironments(known ? others.map((each) => (each.id === id ? changed : each)) : [...others, changed])
      this.progress(id, 'idle')
      return changed
    })
  }

  removeEnvironment(id: string) {
    return this.answer('removeEnvironment', [id], () =>
      this.changeEnvironments(this.environments!.filter((each) => each.id !== id))
    )
  }

  /** What comes of it is up to the test, with `progress`. */
  startEnvironment(id: string) {
    return this.answer('startEnvironment', [id], () => undefined)
  }

  stopEnvironment(id: string) {
    return this.answer('stopEnvironment', [id], () => undefined)
  }

  /** What it starts is up to the test. */
  async answerRequest(id: string, accept: boolean, revision: string) {
    const { held } = this
    const answer = await this.answer('answerRequest', [id, accept, revision], () => undefined)
    await held
    if (answer.ok) this.setRequests(this.requests!.filter((request) => request.id !== id))
    return answer
  }

  /** As the engine sends them: none is the same object as before. */
  setRequests(requests: ServiceRequest[]): void {
    this.requests = structuredClone(requests)
    this.emit({ event: 'requests.updated', data: { requests: this.requests } })
  }

  async stopDetected(id: string) {
    const { held } = this
    const answer = await this.answer('stopDetected', [id], () => undefined)
    await held
    if (answer.ok) this.setDetected(this.detected!.filter((server) => server.id !== id))
    return answer
  }

  async adoptDetected(params: AdoptedServer): Promise<Result<Service>> {
    const { held } = this
    const answer = await this.answer('adoptDetected', [params], () => undefined)
    await held
    // Then there is nothing in its place.
    if (answer.ok || answer.code === 'port_in_use') {
      this.setDetected(this.detected!.filter((server) => server.id !== params.id))
    }
    if (!answer.ok) return answer
    const project = this.projects.find(({ path }) => params.folder.startsWith(path))!
    const { name, command, port } = params
    const folder = params.folder.slice(project.path.length + 1)
    const added: Service = { id: `service-${(this.services?.length ?? 0) + 1}`, projectId: project.id, name, command, folder, port }
    this.changeServices([...(this.services ?? []), added])
    this.replace(added.id)
    return ok(added)
  }

  setDetected(detected: Detected[]): void {
    this.detected = structuredClone(detected)
    this.emit({ event: 'detected.updated', data: { detected: this.detected } })
  }

  changeEnvironments(environments: Environment[]): void {
    this.environments = environments
    this.emit({ event: 'environments.updated', data: { environments } })
  }

  /** The items that are not given are stopped. */
  progress(id: string, phase: EnvironmentProgress['phase'], items: Record<string, Partial<ItemProgress>> = {}): void {
    const { items: all } = this.environments!.find((each) => each.id === id)!
    const data: EnvironmentProgress = {
      id,
      phase,
      items: all.map(({ key }) => ({ key, state: 'stopped', detail: null, ...items[key] }))
    }
    this.environmentProgress = [...this.environmentProgress.filter((each) => each.id !== id), data]
    this.emit({ event: 'environment.progress', data })
  }

  async openContainerLogs(params: Parameters<TermoApi['openContainerLogs']>[0]): Promise<Result<Session>> {
    const { held } = this
    const answer = await this.answer('openContainerLogs', [params], () => {
      const { service, projectId } = this.containers!.find(({ id }) => id === params.id)!
      const { cols, rows } = params
      this.lastLog += 1
      const opened = session(this.lastLog, projectId!, { kind: 'logs', title: service, cols, rows })
      this.logs.push(opened)
      return opened
    })
    await held
    return answer
  }

  private lastLog = 100

  private logOf = (id: number) => this.logs.find((log) => log.id === id)

  /** As when the container stops. */
  endLog(id: number): void {
    const ended: Session = { ...this.logOf(id)!, status: 'exited', exitCode: 0 }
    this.logs = this.logs.map((log) => (log.id === id ? ended : log))
    this.emit({ event: 'session.updated', data: ended })
  }

  /** As when nobody is attached to it. */
  closeLog(id: number): void {
    this.logs = this.logs.filter((log) => log.id !== id)
    this.emit({ event: 'session.closed', data: { id } })
  }

  watchMonitor(on: boolean) {
    return this.answer('watchMonitor', [on], () => undefined)
  }

  sessionOf(serviceId: string): Session | undefined {
    return this.sessions.find((session) => session.serviceId === serviceId)
  }

  /** Its program ends. Well, or because it was asked to, if `stopped`. */
  end(serviceId: string, stopped: boolean, exitCode: number | null = stopped ? 0 : 1): void {
    this.update(this.sessionOf(serviceId)!.id, { status: 'exited', stopping: false, stopped, exitCode })
  }

  private async launch(name: 'startService' | 'restartService', params: { id: string }): Promise<Result<Session>> {
    const refused = this.errors[name] !== undefined
    const { held } = this
    // The call is known at once, and what it does only later.
    if (held) {
      this.calls.push([name, params])
      await held
      if (refused) return failed(this.errors[name]!, this.codes[name])
      return ok(this.replace(params.id))
    }
    return this.answer(name, [params], () => this.replace(params.id))
  }

  private replace(id: string): Session {
    const old = this.sessionOf(id)
    const next = Math.max(0, ...this.sessions.map((other) => other.id)) + 1
    // It ends before it is gone.
    if (old?.status === 'running') this.end(id, true)
    if (old) this.drop(old.id)
    const created = serviceSession(next, this.services!.find((service) => service.id === id)!)
    this.sessions.push(created)
    this.emit({ event: 'session.created', data: created })
    return created
  }

  changeServices(services: Service[]): void {
    this.services = services
    this.emit({ event: 'services.updated', data: { services } })
  }

  setSettings(settings: Settings) {
    return this.answer('setSettings', [settings], () => {
      this.settings = settings
      this.emit({ event: 'settings.updated', data: settings })
      return settings
    })
  }

  pluginStates() {
    return this.answer('pluginStates', [], () => ({ ...this.plugins, 'codex-services': this.codexServices }))
  }

  installPlugin(name: PluginName) {
    return this.answer('installPlugin', [name], () => {
      if (name === 'codex-services') this.codexServices = 'installed'
      else this.plugins = { ...this.plugins, [name]: name === 'codex' ? 'needs-approval' : 'installed' }
    })
  }

  removePlugin(name: PluginName) {
    return this.answer('removePlugin', [name], () => {
      if (name === 'codex-services') this.codexServices = 'available'
      else this.plugins = { ...this.plugins, [name]: 'available' }
    })
  }

  codexLimits() {
    return this.answer('codexLimits', [], () => this.codex)
  }

  onCodexLimits(callback: (limits: CodexLimits) => void) {
    this.limitListeners.add(callback)
    return () => void this.limitListeners.delete(callback)
  }

  /** As when Codex was asked. */
  readCodexLimits(limits: CodexLimits): void {
    this.codex = limits
    for (const listener of this.limitListeners) listener(limits)
  }

  onPluginActive(callback: (agent: AgentName) => void) {
    this.activeListeners.add(callback)
    return () => void this.activeListeners.delete(callback)
  }

  /** As the first notice of an agent does. */
  activate(agent: AgentName): void {
    for (const listener of this.activeListeners) listener(agent)
  }

  update(id: number, change: Partial<Session>): Session {
    const updated = { ...this.sessions.find((session) => session.id === id)!, ...change }
    this.sessions = this.sessions.map((session) => (session.id === id ? updated : session))
    this.emit({ event: 'session.updated', data: updated })
    return updated
  }

  private drop(id: number): void {
    this.sessions = this.sessions.filter((session) => session.id !== id)
    this.emit({ event: 'session.closed', data: { id } })
  }

  async loadLayout() {
    return this.layout
  }

  saveLayout(layout: Layout) {
    this.saved.push(layout)
  }

  restartDaemon() {
    return this.answer('restartDaemon', [], () => this.setStatus('connected'))
  }

  updateApp(endSessions: boolean) {
    return this.answer('updateApp', [endSessions], () => undefined)
  }

  onUpdateState(callback: (state: UpdateState) => void) {
    this.updateListeners.add(callback)
    callback(this.updateState)
    return () => void this.updateListeners.delete(callback)
  }

  setUpdate(available: boolean, failure: string | null = null): void {
    this.updateState = { available, failure }
    for (const listener of this.updateListeners) listener(this.updateState)
  }

  onEvent(callback: (e: DaemonEvent) => void) {
    this.eventListeners.add(callback)
    return () => void this.eventListeners.delete(callback)
  }

  onConnection(callback: (s: ConnectionStatus) => void) {
    this.statusListeners.add(callback)
    void Promise.resolve().then(() => callback(this.status))
    return () => void this.statusListeners.delete(callback)
  }

  onOpenSession(callback: (id: number) => void) {
    this.openListeners.add(callback)
    return () => void this.openListeners.delete(callback)
  }

  /** As a click on a notification does. */
  openSession(id: number): void {
    for (const listener of this.openListeners) listener(id)
  }

  onOutput(callback: (id: number, offset: number, data: Uint8Array) => void) {
    this.outputListeners.add(callback)
    return () => void this.outputListeners.delete(callback)
  }

  output(id: number, offset: number, text: string): void {
    for (const listener of this.outputListeners) listener(id, offset, new TextEncoder().encode(text))
  }

  attach(id: number) {
    return this.answer('attach', [id], () => this.replay)
  }

  async paste() {
    return this.clipboard
  }

  readonly refreshCodexLimits = this.record('refreshCodexLimits')
  readonly seen = this.record('seen')
  readonly resize = this.record('resize')
  readonly detach = (id: number) => {
    this.calls.push(['detach', id])
    if (this.logOf(id)) this.closeLog(id)
  }
  readonly ack = this.record('ack')
  readonly input = this.record('input')
  readonly copy = this.record('copy')
  readonly openLink = this.record('openLink')

  private record(name: keyof TermoApi) {
    return (...args: unknown[]) => void this.calls.push([name, ...args])
  }
}
