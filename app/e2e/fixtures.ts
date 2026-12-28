// A built app with a real engine in temporary directories. Nothing of whoever
// runs the tests is seen: not their home, shell, programs, display or clipboard.

import type { ChildProcess } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, type ElectronApplication, expect, type Locator, type Page, test as base } from '@playwright/test'
import { DaemonClient } from '../src/main/daemon-client'
import { endpointPath } from '../src/main/daemon-process'
import { FAKE_AGENT, FAKE_SESSION } from '../src/main/test-support/fake-agent'
import { FakeDocker } from './fake-docker'
import type { AgentName, AgentStatus, EngineSnapshot, Session, TermoApi } from '../src/shared/api'

declare const window: { termo: TermoApi }

export const appDir = join(import.meta.dirname, '..')

export const PROMPT = 'ready$ '

/** What the stand-ins do for the app and the engine, before anything else. */
const COMMANDS = [
  'case "$1" in',
  '  plugin|app-server) exec "$HOME/plugin-commands/${0##*/}" "$@" ;;',
  '  --help) echo "  --no-daemon"; exit ;;',
  'esac'
].join('\n')

type Modifier = 'control' | 'shift'

export interface Options {
  /** The packaged executable. Without it, the build in `out`. */
  executablePath?: string
  /** The engine to start. The one of the repository, or that of the variable of whoever runs the tests. */
  engine?: string
}

export class Termo {
  readonly root = mkdtempSync(join(tmpdir(), 'termo-e2e-'))
  readonly home = join(this.root, 'home')
  /** The folder added as a project, where its shells start. */
  readonly project = join(this.root, 'projeto')
  readonly env: Record<string, string>
  /** The only one that the engine and the shells can find or reach. */
  readonly docker: FakeDocker
  private running: ElectronApplication | undefined
  /** Its process, which Playwright does not tell once it is gone. */
  private child: ChildProcess | undefined
  page!: Page
  private readonly options: Options

  constructor(options: Options = {}) {
    this.options = options
    // A package has its own.
    const engine = options.engine ?? (options.executablePath ? undefined : process.env['TERMO_DAEMON_BIN'])
    const bin = join(this.home, 'bin')
    const dockerHost = `unix://${join(this.root, 'no-docker')}`
    mkdirSync(bin, { recursive: true })
    mkdirSync(this.project)
    // Stand-ins for the agents: the real ones are never started.
    const commands = join(this.home, 'plugin-commands')
    const sessions = join(this.home, 'agent-sessions')
    mkdirSync(commands)
    mkdirSync(sessions)
    for (const agent of ['claude', 'codex']) {
      const script = `echo "fake ${agent} ready $*"\nstty raw -echo\nexec cat -v > "$HOME/${agent}-input"`
      writeFileSync(join(bin, agent), `#!/bin/sh\n${COMMANDS}\n${script}\n`)
      writeFileSync(join(commands, agent), FAKE_AGENT)
      writeFileSync(join(sessions, agent), FAKE_SESSION)
      for (const folder of [bin, commands, sessions]) chmodSync(join(folder, agent), 0o755)
    }
    this.behave({})
    this.docker = new FakeDocker(this.home)
    // After /etc/profile, which changes PATH and the prompt.
    writeFileSync(
      join(this.home, '.bash_profile'),
      [
        `export PATH="$HOME/bin:/usr/bin:/bin"`,
        // Of the real program too, if one ever ran.
        `export DOCKER_HOST=${dockerHost}`,
        `unset PROMPT_COMMAND`,
        `PS1='${PROMPT}'`,
        `bind 'set enable-bracketed-paste on'`,
        ''
      ].join('\n')
    )
    // Nothing else is inherited: without DISPLAY and WAYLAND_DISPLAY there is no
    // screen to open a window on, nor a clipboard of the person to touch.
    this.env = {
      PATH: `${bin}:/usr/bin:/bin`,
      HOME: this.home,
      XDG_CONFIG_HOME: join(this.home, '.config'),
      XDG_DATA_HOME: join(this.home, '.local/share'),
      SHELL: '/bin/bash',
      LANG: 'C.UTF-8',
      // No bus, so no notification can reach the desktop of the person.
      DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(this.root, 'no-bus')}`,
      TERMO_RUNTIME_DIR: join(this.root, 'run'),
      TERMO_DATA_DIR: join(this.root, 'data'),
      // An engine without sessions ends by itself. One with a session running
      // does not, even without a window: only `stopEngine` ends it.
      TERMO_IDLE_MS: '10000',
      DOCKER_HOST: dockerHost,
      TERMO_DOCKER_RETRY_MS: '50',
      ...(engine && { TERMO_DAEMON_BIN: engine })
    }
  }

  get app(): ElectronApplication {
    return this.running!
  }

  /** Arguments of Electron, for this and for a second instance. */
  args(): string[] {
    return [
      '--ozone-platform=headless',
      // Without WebGL, xterm.js draws rows that can be read. It is one of the
      // supported ways of running; one test keeps WebGL.
      '--disable-gpu',
      '--disable-software-rasterizer',
      ...(this.options.executablePath ? [] : [appDir])
    ]
  }

  async launch({ webgl = false } = {}): Promise<Page> {
    this.running = await _electron.launch({
      executablePath: this.options.executablePath,
      args: this.args().filter((arg) => !(webgl && arg.startsWith('--disable-'))),
      cwd: this.root,
      env: this.env,
      // Playwright turns the sandbox off unless asked not to.
      chromiumSandbox: true
    })
    this.child = this.running.process()
    // The clipboard of the headless instance is already its own; this also keeps
    // every read and write of the app in a variable of the test.
    await this.app.evaluate(({ clipboard, shell, dialog, Notification }, folder) => {
      const state = globalThis as unknown as { clipboardText: string; notifications: unknown[] }
      // Kept instead of shown.
      state.notifications = []
      Notification.isSupported = () => true
      Notification.prototype.show = function () {
        state.notifications.push(this)
      }
      state.clipboardText = ''
      clipboard.readText = (async () => state.clipboardText) as never
      clipboard.writeText = (async (text: string) => void (state.clipboardText = text)) as never
      shell.openExternal = async () => {}
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as never
    }, this.project)
    this.page = await this.app.firstWindow()
    return this.page
  }

  /** What the app will paste. */
  async setClipboard(text: string): Promise<void> {
    await this.app.evaluate((_, value) => {
      const state = globalThis as unknown as { clipboardText: string }
      state.clipboardText = value
    }, text)
  }

  /** Closes the window and quits. The engine stays. */
  async close(): Promise<void> {
    const app = this.running
    if (!app) return
    this.running = undefined
    const child = this.child!
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    await app.close().catch(() => {})
    clearTimeout(timer)
  }

  async dispose(): Promise<void> {
    await this.close()
    await this.stopEngine()
    this.endLeftovers()
    rmSync(this.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }

  /** The process id of the engine listening, if one is. */
  async enginePid(timeoutMs = 1000): Promise<number | undefined> {
    return (await this.askEngine(timeoutMs))?.pid
  }

  /** Which program it runs. */
  async engineBuild(): Promise<string | undefined> {
    return (await this.askEngine(1000))?.build
  }

  private async askEngine(timeoutMs: number): Promise<DaemonClient | undefined> {
    try {
      const client = await DaemonClient.connect(endpointPath(this.env), {}, timeoutMs)
      client.close()
      return client
    } catch {
      return undefined
    }
  }

  async stopEngine(): Promise<void> {
    const endpoint = endpointPath(this.env)
    if (!(await isListening(endpoint))) return
    const pid = await this.enginePid(10_000)
    if (pid === undefined) {
      // It may have been leaving.
      if (!(await isListening(endpoint))) return
      throw new Error(`the engine of ${this.root} does not answer, and was left running`)
    }
    process.kill(pid, 'SIGTERM')
    await expect.poll(() => isAlive(pid), { message: `engine ${pid} to stop` }).toBe(false)
  }

  /** What the agents of this test left out of their terminals, which no engine ends. Only they have this home. */
  private endLeftovers(): void {
    if (process.platform !== 'linux') return
    for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
      try {
        const vars = readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')
        if (vars.includes(`HOME=${this.home}`)) process.kill(Number(pid), 'SIGKILL')
      } catch {
        // Gone, or of somebody else.
      }
    }
  }

  /** Changes what the commands about plugins do. */
  behave(behavior: { trust?: 'trusted' | 'untrusted' | 'by-hand'; fail?: Record<string, string>; limits?: object }): void {
    writeFileSync(join(this.home, 'behave'), JSON.stringify(behavior))
  }

  /** The commands about plugins that an agent was given. */
  pluginCalls(agent: AgentName): string[] {
    const calls = this.records<{ agent: AgentName; args: string[] }>('calls')
    return calls.filter((call) => call.agent === agent).map(({ args }) => args.join(' '))
  }

  /**
   * From now on `claude` and `codex` work as FAKE_SESSION says, running the
   * hooks that are installed. None is yet.
   */
  installWorkingAgents(): void {
    this.behave({ trust: 'by-hand' })
    for (const agent of ['claude', 'codex']) {
      writeFileSync(join(this.home, 'bin', agent), `#!/bin/sh\n${COMMANDS}\nexec "$HOME/agent-sessions/${agent}" "$@"\n`)
    }
  }

  /** The card of an agent in Agora. */
  card(name: 'Claude Code' | 'Codex'): Locator {
    return this.page.getByRole('article', { name: `Avisos do ${name}` })
  }

  /** With agents that work, activates the notices of Claude Code from its card. */
  async activateClaude(): Promise<void> {
    this.installWorkingAgents()
    await this.page.getByRole('button', { name: /^Agora/ }).click()
    await this.card('Claude Code').getByRole('button', { name: 'Ativar' }).click()
    await expect(this.card('Claude Code')).toContainText('Abra uma sessão nova do Claude Code')
  }

  /** The same for Codex, whose hooks are still to be approved with `/hooks`. */
  async activateCodex(): Promise<void> {
    this.installWorkingAgents()
    await this.page.getByRole('button', { name: /^Agora/ }).click()
    await this.card('Codex').getByRole('button', { name: 'Ativar' }).click()
    await expect(this.card('Codex')).toContainText('Falta aprovar, uma única vez.')
  }

  /** Asks the agent of the focused terminal for something, which it begins to do. */
  async prompt(session: number, text = 'faça o deploy'): Promise<void> {
    await this.run(text)
    await this.expectStatus(session, 'working')
  }

  /** What the model of an agent that is working does next. */
  cue(session: number, cue: { do: 'run'; command: string } | { do: 'ask'; question: string } | { do: 'stop' }): void {
    appendFileSync(join(this.home, `cues-${session}`), `${JSON.stringify(cue)}\n`)
  }

  async agentOf(session: number): Promise<Session['agent']> {
    return (await this.state()).sessions.find(({ id }) => id === session)?.agent
  }

  async expectStatus(session: number, status: AgentStatus | undefined): Promise<void> {
    await expect.poll(async () => (await this.agentOf(session))?.status, { message: `status of ${session}` }).toBe(status)
  }

  private records<T>(name: string): T[] {
    const path = join(this.home, name)
    if (!existsSync(path)) return []
    return readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as T)
  }

  /** The hooks that the agents ran. */
  hooks(): { agent: AgentName; name: string; ofTermo: boolean; status: number | null; output: string }[] {
    return this.records('hooks')
  }

  /** The process of the last agent started in a session. */
  agentPid(session: number): number {
    return this.records<{ pid: number; session: number }>('sessions').findLast((entry) => entry.session === session)!.pid
  }

  file(name: string): string {
    return join(this.project, name)
  }

  /** The content of a file written by a shell, or undefined. */
  read(name: string): string | undefined {
    const path = this.file(name)
    return existsSync(path) ? readFileSync(path, 'utf8') : undefined
  }

  async expectFile(name: string, content: string, timeout = 10_000): Promise<void> {
    await expect.poll(() => this.read(name), { timeout }).toBe(content)
  }

  async state(): Promise<EngineSnapshot> {
    const result = await this.page.evaluate(() => window.termo.state())
    if (!result.ok) throw new Error(result.message)
    return result.value
  }

  /** Adds a folder, created if needed, and makes it the current project. */
  async addProject(name = 'projeto'): Promise<void> {
    const folder = join(this.root, name)
    mkdirSync(folder, { recursive: true })
    await this.app.evaluate(({ dialog }, folder) => {
      dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [folder] })) as never
    }, folder)
    await this.page.getByRole('navigation').getByRole('button', { name: 'Adicionar projeto' }).click()
    await expect(this.page.getByRole('heading', { level: 1, name, exact: true })).toBeVisible()
  }

  /**
   * Opens a session through the dialog, and waits until it can be typed into.
   * The engine gives every shell the same title: `name` tells them apart.
   */
  async newSession(kind: 'Terminal' | 'Claude Code' | 'Codex' = 'Terminal', name?: string): Promise<Locator> {
    const before = (await this.state()).sessions.map(({ id }) => id)
    await this.page.getByRole('navigation').getByRole('button', { name: 'Nova sessão', exact: true }).click()
    const dialog = this.page.getByRole('dialog')
    await dialog.getByRole('radio', { name: kind }).check()
    await dialog.getByRole('button', { name: 'Abrir sessão' }).click()
    await expect.poll(async () => (await this.state()).sessions.length).toBe(before.length + 1)
    const { id, title } = (await this.state()).sessions.find((session) => !before.includes(session.id))!
    if (name !== undefined) {
      await this.page.evaluate(([id, name]) => window.termo.renameSession(id, name), [id, name] as const)
    }
    const pane = this.pane(name ?? title)
    const ready = kind === 'Terminal' ? PROMPT.trim() : `fake ${kind === 'Codex' ? 'codex' : 'claude'} ready`
    await expect.poll(() => this.screen(pane)).toContain(ready)
    await expect(pane.locator('textarea')).toBeFocused()
    return pane
  }

  pane(title: string): Locator {
    return this.page.locator('section.pane').filter({ has: this.page.locator('.pane-title', { hasText: exact(title) }) })
  }

  /** What is on screen in a terminal, without the WebGL renderer. */
  async screen(pane: Locator = this.page.locator('section.pane').first()): Promise<string> {
    const rows = await pane.locator('.xterm-rows > div').allTextContents()
    return rows.map((row) => row.replaceAll('\u00a0', ' ').trimEnd()).join('\n')
  }

  /**
   * A shortcut, of Ctrl+Shift unless told otherwise, and then other keys, all of
   * them sent before the page takes the first one: as from somebody who types fast.
   */
  async pressAtOnce(shortcut: string, keys: string[], modifiers: Modifier[] = ['control', 'shift']): Promise<void> {
    // Longer than it takes to send them. Nothing waits for it to pass but the page.
    const busy = this.page.evaluate(() => {
      const end = Date.now() + 300
      while (Date.now() < end);
    })
    await this.app.evaluate(
      ({ BrowserWindow }, { shortcut, keys, modifiers }) => {
        const { webContents } = BrowserWindow.getAllWindows()[0]!
        webContents.sendInputEvent({ type: 'keyDown', keyCode: shortcut, modifiers })
        webContents.sendInputEvent({ type: 'keyUp', keyCode: shortcut, modifiers })
        for (const keyCode of keys) {
          webContents.sendInputEvent({ type: 'keyDown', keyCode })
          if (keyCode.length === 1 || keyCode === 'Enter') webContents.sendInputEvent({ type: 'char', keyCode })
          webContents.sendInputEvent({ type: 'keyUp', keyCode })
        }
      },
      { shortcut, keys, modifiers }
    )
    await busy
  }

  /** Types a command in the focused terminal and runs it. */
  async run(command: string): Promise<void> {
    await this.page.keyboard.type(command)
    await this.page.keyboard.press('Enter')
  }
}

const exact = (text: string) => new RegExp(`^${text.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)

/** Looks at the window in each size. With `TERMO_SHOTS`, keeps a picture of it too. */
export async function atEachSize(termo: Termo, name: string, look: () => Promise<void>): Promise<void> {
  const shots = process.env['TERMO_SHOTS']
  if (shots) mkdirSync(shots, { recursive: true })
  for (const [size, width, height] of [
    ['largo', 1600, 900],
    ['padrao', 1200, 800],
    ['estreito', 800, 600]
  ] as const) {
    await termo.app.evaluate(
      ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]!.setContentSize(size[0]!, size[1]!),
      [width, height]
    )
    await expect
      .poll(() => termo.page.evaluate(() => (globalThis as unknown as { innerWidth: number }).innerWidth))
      .toBe(width)
    // Only what is inside of the window scrolls.
    expect(await termo.page.evaluate('document.documentElement.scrollHeight - innerHeight')).toBe(0)
    await look()
    if (shots) await termo.page.screenshot({ path: join(shots, `${name}-${size}.png`) })
  }
}

/** Whether there is an engine, even one that answers nothing. */
function isListening(endpoint: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection(endpoint)
    socket.once('error', () => resolve(false))
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
  })
}

/**
 * Clicks on what a service can do, as a person who waits to see what it did. The
 * window takes a click right after another as part of the same one.
 */
export async function pressService(button: Locator, happened: () => Promise<void>): Promise<void> {
  await expect(async () => {
    await button.click({ timeout: 1000 })
    await happened()
  }).toPass({ timeout: 20_000 })
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export const test = base.extend<{ termo: Termo }>({
  // The second argument is called `provide`, not to look like a React hook.
  termo: async ({}, provide) => {
    const termo = new Termo()
    try {
      await termo.launch()
      await provide(termo)
    } finally {
      await termo.dispose()
    }
  }
})

export { expect }
