// Installs, in Claude Code and in Codex, the plugins that tell the engine what
// the agent is doing and teach the agent to use services. Everything goes through the `plugin` commands of the
// agent itself, which is found as in a session: by the login shell.

import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { PluginName, PluginState, PluginStates, Result } from '../shared/api'
import type { AgentName, DaemonEvent } from '../shared/protocol'
import { LIMITS_MODULE, LIMITS_SOURCE } from './claude-limits-mod'
import { type CodexReading, codexReading } from './codex-limits'
import { SKILL_NAMES, servicesSkill } from './services-skill'

export type Agent = AgentName

export interface AgentPlugins {
  states(): Promise<PluginStates>
  /** Also updates it, and enables it if it was disabled. */
  install(name: PluginName): Promise<Result<void>>
  remove(name: PluginName): Promise<Result<void>>
  /** To be called on the notices of each agent. */
  markActive(agent: Agent): void
  /** Asks Codex for the limits of the plan, only if the plugin is there. */
  codexLimits(): Promise<CodexReading>
}

export interface AgentPluginsOptions {
  /** Where the files of the plugins and `agents.json` are kept. */
  dataDir: string
  env: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  /** Limit for each command of an agent. */
  timeoutMs?: number
}

interface Plugin {
  agent: Agent
  marketplace: string
  plugin: string
}

/**
 * The skill for Codex has a marketplace of its own. Codex updates by itself what
 * is installed when the version in the folder of a marketplace changes: in the
 * same one, installing the skill could change the hooks and ask for a new approval.
 */
const PLUGINS: Record<PluginName, Plugin> = {
  claude: { agent: 'claude', marketplace: 'termo', plugin: 'termo-status' },
  codex: { agent: 'codex', marketplace: 'termo', plugin: 'termo-status' },
  'codex-services': { agent: 'codex', marketplace: 'termo-services', plugin: 'termo-services' }
}

const idOf = (name: PluginName) => `${PLUGINS[name].plugin}@${PLUGINS[name].marketplace}`

/**
 * Codex lists only our marketplace. For all of them, a person signed in with
 * ChatGPT waits for the whole catalog of OpenAI, which may take minutes.
 */
const listOf = (name: PluginName) =>
  name === 'claude'
    ? ['plugin', 'list', '--json']
    : ['plugin', 'list', '--marketplace', PLUGINS[name].marketplace, '--json']

/**
 * Of the plugins, not of Termo. Change the one of a plugin whenever a file of it
 * changes, and only then: any difference in the hooks makes Codex ask the person
 * for a new approval.
 */
export const PLUGIN_VERSIONS: Record<PluginName, string> = {
  claude: '1.2.0',
  codex: '1.0.0',
  'codex-services': '1.0.0'
}

const AGENT_NAMES: Record<Agent, string> = { claude: 'Claude Code', codex: 'Codex' }

const COMMON_EVENTS = [
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PermissionRequest',
  'SubagentStop',
  'Stop',
  'Interrupt'
]
const CLAUDE_EVENTS = [
  'PostToolUseFailure',
  'PermissionDenied',
  'Notification',
  'Elicitation',
  'ElicitationResult',
  'StopFailure'
]

function hooksOf(agent: Agent): object {
  // Silent and with exit code 0 no matter what: 2 would block the agent.
  const command = `sh -c 'test -z "$TERMO_HOOK" || "$TERMO_HOOK" hook ${agent} 2>/dev/null || true'`
  const events = agent === 'claude' ? [...COMMON_EVENTS, ...CLAUDE_EVENTS] : COMMON_EVENTS
  const groups = events.map((event) => [
    event,
    [
      {
        ...(event === 'Notification' && { matcher: 'permission_prompt' }),
        hooks: [{ type: 'command', command, timeout: 1 }]
      }
    ]
  ])
  // A Claude Code from before 2.1.287 has no modules, and only the hooks work.
  return { hooks: Object.fromEntries(groups), ...(agent === 'claude' && { modules: [LIMITS_MODULE] }) }
}

const DESCRIPTIONS: Record<PluginName, string> = {
  claude: 'Mostra no Termo o status do agent e ensina o agent a usar os serviços do Termo',
  codex: 'Mostra no Termo o status do agent',
  'codex-services': 'Ensina o Codex a usar os serviços do Termo'
}

/** The files of the marketplace of a plugin, by relative path. The same bytes every time. */
export function pluginFiles(name: PluginName): Record<string, string> {
  const { agent, marketplace, plugin } = PLUGINS[name]
  const description = DESCRIPTIONS[name]
  const manifest = { name: plugin, version: PLUGIN_VERSIONS[name], description }
  const files: Record<string, object> =
    agent === 'claude'
      ? {
          '.claude-plugin/marketplace.json': {
            name: marketplace,
            owner: { name: 'Termo' },
            plugins: [{ name: plugin, source: `./${plugin}`, description }]
          },
          [`${plugin}/.claude-plugin/plugin.json`]: manifest
        }
      : {
          '.agents/plugins/marketplace.json': {
            name: marketplace,
            plugins: [
              {
                name: plugin,
                source: { source: 'local', path: `./${plugin}` },
                policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
                category: 'Productivity'
              }
            ]
          },
          [`${plugin}/.codex-plugin/plugin.json`]: {
            ...manifest,
            ...(name === 'codex-services' && { skills: './skills/' })
          }
        }
  if (name !== 'codex-services') files[`${plugin}/hooks/hooks.json`] = hooksOf(agent)
  const texts = Object.entries(files).map(([path, value]) => [path, `${JSON.stringify(value, null, 2)}\n`])
  if (name === 'claude') texts.push([join(plugin, 'hooks', LIMITS_MODULE), LIMITS_SOURCE])
  if (name !== 'codex') texts.push([`${plugin}/skills/${SKILL_NAMES[agent]}/SKILL.md`, servicesSkill(agent)])
  return Object.fromEntries(texts)
}

const failure = (code: string, message: string) => ({ ok: false as const, code, message })
type Failure = ReturnType<typeof failure>
const done: Result<void> = { ok: true, value: undefined }

/** What the agent says about the plugin. */
interface Installed {
  version: unknown
  enabled: boolean
  /** Only from Claude Code, which reads the plugin where it is. */
  folder?: string
}

type Inspection =
  | { ok: true; plugin: Installed | undefined }
  | (Failure & { /** Whether the agent may exist. */ present: boolean })

/**
 * The agent whose hooks are behind an event, if any. A failure may be of one that
 * ended with an error, which the engine works out without them.
 */
export function reportingAgent({ event, data }: DaemonEvent): Agent | undefined {
  return event === 'session.updated' && data.status === 'running' && data.agent?.status !== 'failed'
    ? data.agent?.name : undefined
}

export function createAgentPlugins(options: AgentPluginsOptions): AgentPlugins {
  const { platform = process.platform, timeoutMs = 60_000 } = options
  const dataDir = resolve(options.dataDir)
  const env = Object.fromEntries(Object.entries(options.env).filter(([name]) => !name.startsWith('TERMO_')))
  const active = loadActive(dataDir)

  const folderOf = (name: PluginName) => join(dataDir, 'agent-plugins', name)
  const run = (agent: Agent, args: string[], talk?: Talk) =>
    talk
      ? runInShell([agent, ...args], { ...env, ...NO_REMOTE_CONTROL }, Math.min(timeoutMs, TRUST_TIMEOUT_MS), talk)
      : runInShell([agent, ...args], env, timeoutMs)

  function setActive(agent: Agent, value: boolean): void {
    if (active.has(agent) === value) return
    if (value) active.add(agent)
    else active.delete(agent)
    try {
      saveActive(dataDir, active)
    } catch (error) {
      console.error('Não foi possível salvar o estado dos agents:', error)
    }
  }

  /** Runs a command that has to succeed. */
  async function command(agent: Agent, ...args: string[]): Promise<Failure | undefined> {
    return failureOf(agent, await run(agent, ['plugin', ...args]))
  }

  function failureOf(agent: Agent, output: Output): Failure | undefined {
    const name = AGENT_NAMES[agent]
    if (output.timedOut) {
      return failure('timeout', `O ${name} não respondeu em ${Math.ceil(timeoutMs / 1000)} segundos.`)
    }
    if (!output.started) return failure('shell_failed', 'Não foi possível executar comandos no seu shell.')
    if (output.code === 0) return undefined
    if (output.code === 127) return failure('agent_not_found', `O ${name} não foi encontrado.`)
    const line = lastLine(output.stderr) || lastLine(output.stdout)
    return failure('agent_failed', line ? `Erro do ${name}: ${line}` : `O ${name} não concluiu a operação.`)
  }

  async function inspect(name: PluginName): Promise<Inspection> {
    const { agent } = PLUGINS[name]
    const output = await run(agent, listOf(name))
    const failed = failureOf(agent, output)
    if (failed) return { ...failed, present: output.started && failed.code !== 'agent_not_found' }
    try {
      const plugin = findPlugin(name, JSON.parse(output.stdout))
      if (!plugin?.enabled && name === agent) setActive(agent, false)
      return { ok: true, plugin }
    } catch {
      const message = `O ${AGENT_NAMES[agent]} deu uma resposta que o Termo não entende.`
      return { ...failure('agent_failed', message), present: true }
    }
  }

  /** Not when Claude Code reads another folder, such as one of a data directory that moved. */
  function isOurs({ folder }: Installed): boolean {
    if (folder === undefined) return true
    try {
      return realpathSync(folder) === realpathSync(join(folderOf('claude'), PLUGINS.claude.plugin))
    } catch {
      return false
    }
  }

  async function stateOf(name: PluginName): Promise<PluginState> {
    // Only the hooks give notices.
    const works = () => name !== 'codex-services' && active.has(name)
    const found = await inspect(name)
    if (!found.ok) {
      if (found.code === 'agent_not_found') return 'absent'
      // Nothing is known now: a slow shell does not undo what was seen to work.
      return works() ? 'active' : found.present ? 'available' : 'absent'
    }
    const { plugin } = found
    if (!plugin?.enabled) return 'available'
    if (plugin.version !== PLUGIN_VERSIONS[name] || !isOurs(plugin)) return 'outdated'
    if (name === 'codex' && (await needsApproval())) return 'needs-approval'
    return works() ? 'active' : 'installed'
  }

  /** False if Codex does not tell. */
  async function needsApproval(): Promise<boolean> {
    // Of no thread, whose list could be from before a change.
    const answer = await askCodex({ method: 'hooks/list', params: {} })
    if (!answer) return false
    return hooksIn(answer).some((hook) => hook.trustStatus === 'untrusted' || hook.trustStatus === 'modified')
  }

  async function codexLimits(): Promise<CodexReading> {
    const found = await inspect('codex')
    if (!found.ok) return { status: found.code === 'agent_not_found' ? 'off' : 'failed' }
    if (!found.plugin?.enabled) return { status: 'off' }
    // Without parameters: Codex 0.139 refuses any, and none is needed.
    return codexReading(await askCodex({ method: 'account/rateLimits/read' }))
  }

  /** Asks a Codex process of our own, which ends here. Undefined without an answer. */
  async function askCodex(request: { method: string; params?: object }): Promise<Json | undefined> {
    let answered: Json | undefined
    // Without a subcommand it serves only us, by its input and output: `daemon`
    // and `proxy` are what reaches the shared server.
    await run('codex', ['app-server'], (line, send) => {
      if (line === null) {
        send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'termo', version: PLUGIN_VERSIONS.codex } } })
        return false
      }
      const answer = parseObject(line)
      if (answer?.['method'] !== undefined) return false
      if (answer?.['id'] === 1) {
        if (answer['error'] !== undefined) {
          answered = answer
          return true
        }
        send({ method: 'initialized' })
        send({ id: 2, ...request })
      }
      if (answer?.['id'] !== 2) return false
      answered = answer
      return true
    })
    return answered
  }

  async function install(name: PluginName): Promise<Result<void>> {
    const before = await inspect(name)
    if (!before.ok) return failure(before.code, before.message)
    try {
      writeFiles(dataDir, folderOf(name), pluginFiles(name))
    } catch (error) {
      console.error('Não foi possível gravar os arquivos do plugin:', error)
      return failure('write_failed', 'Não foi possível gravar os arquivos do plugin.')
    }
    const failed = await (name === 'claude' ? installInClaude(before.plugin) : installInCodex(name, before.plugin))
    if (failed) return failed

    const after = await inspect(name)
    if (!after.ok) return failure(after.code, after.message)
    if (after.plugin?.enabled && after.plugin.version === PLUGIN_VERSIONS[name]) return done
    return failure('not_confirmed', `O ${AGENT_NAMES[PLUGINS[name].agent]} não confirmou a instalação.`)
  }

  async function installInClaude(plugin: Installed | undefined): Promise<Failure | undefined> {
    // Before the marketplace points to our folder, which could hide it.
    const moved = plugin !== undefined && !isOurs(plugin)
    const failed =
      (await command('claude', 'marketplace', 'add', folderOf('claude'))) ??
      (moved ? await command('claude', 'uninstall', idOf('claude')) : undefined)
    if (failed) return failed
    if (!plugin || moved) return command('claude', 'install', idOf('claude'))
    if (plugin.version !== PLUGIN_VERSIONS.claude) {
      const notUpdated = await command('claude', 'update', idOf('claude'))
      if (notUpdated) return notUpdated
    }
    return plugin.enabled ? undefined : command('claude', 'enable', idOf('claude'))
  }

  async function installInCodex(
    name: Exclude<PluginName, 'claude'>,
    plugin: Installed | undefined
  ): Promise<Failure | undefined> {
    const add = () => command('codex', 'marketplace', 'add', folderOf(name))
    let failed = await add()
    if (failed && /different source/i.test(failed.message)) {
      // The plugin first, or it would stay behind in the configuration.
      failed =
        (plugin && (await command('codex', 'remove', idOf(name)))) ??
        (await command('codex', 'marketplace', 'remove', PLUGINS[name].marketplace)) ??
        (await add())
    }
    // Copies the files again and enables the plugin, also when it is there.
    return failed ?? command('codex', 'add', idOf(name))
  }

  async function remove(name: PluginName): Promise<Result<void>> {
    const { agent } = PLUGINS[name]
    const found = await inspect(name)
    if (!found.ok) return failure(found.code, found.message)
    if (found.plugin) {
      const failed = await command(agent, agent === 'claude' ? 'uninstall' : 'remove', idOf(name))
      if (failed) return failed
      if (name === agent) setActive(agent, false)
    }
    const failed = await command(agent, 'marketplace', 'remove', PLUGINS[name].marketplace)
    // It was already gone.
    if (failed && !/not found in configuration|not configured or installed/i.test(failed.message)) return failed
    return done
  }

  // One operation at a time for each agent. One equal to the last in the line
  // shares its result, so that a double click does not install twice.
  const last = new Map<Agent, { kind: string; result: Promise<unknown> }>()
  function inLine<T>(agent: Agent, kind: string, operation: () => Promise<T>): Promise<T> {
    const previous = last.get(agent)
    if (previous?.kind === kind) return previous.result as Promise<T>
    const result = (previous?.result ?? Promise.resolve()).then(operation, operation)
    const entry = { kind, result }
    last.set(agent, entry)
    const leave = () => {
      if (last.get(agent) === entry) last.delete(agent)
    }
    result.then(leave, leave)
    return result
  }

  if (platform === 'win32') {
    // The command of the hooks has no version for it yet.
    const refused = async () => failure('unsupported', 'Os avisos dos agents ainda não funcionam no Windows.')
    return {
      states: async () => ({ claude: 'absent', codex: 'absent', 'codex-services': 'absent' }),
      install: refused,
      remove: refused,
      markActive: () => {},
      codexLimits: async () => ({ status: 'off' })
    }
  }
  return {
    async states() {
      const [claude, [codex, services]] = await Promise.all([
        inLine('claude', 'state', () => stateOf('claude')),
        inLine('codex', 'state', () => Promise.all([stateOf('codex'), stateOf('codex-services')]))
      ])
      return { claude, codex, 'codex-services': services }
    },
    install: (name) => inLine(PLUGINS[name].agent, `install ${name}`, () => install(name)),
    remove: (name) => inLine(PLUGINS[name].agent, `remove ${name}`, () => remove(name)),
    markActive: (agent) => setActive(agent, true),
    codexLimits
  }
}

type Json = Record<string, unknown>
const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function parseObject(text: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(text)
    return isObject(value) ? value : undefined
  } catch {
    return undefined
  }
}

/** Throws if the list has another format. */
function findPlugin(name: PluginName, list: unknown): Installed | undefined {
  const entries = name === 'claude' ? list : (list as Json | null)?.['installed']
  if (!Array.isArray(entries)) throw new Error('unknown format')
  const found = entries.filter(isObject).find((entry) =>
    name === 'claude'
      ? // The person may also have it in one project, which is not ours to change.
        entry['id'] === idOf(name) && (entry['scope'] ?? 'user') === 'user'
      : entry['pluginId'] === idOf(name) && entry['installed'] !== false
  )
  if (!found) return undefined
  const folder = found['readFromFolder']
  return {
    version: found['version'],
    enabled: found['enabled'] !== false,
    ...(typeof folder === 'string' && { folder })
  }
}

/** The hooks of our plugin in an answer to `hooks/list`. */
function hooksIn(answer: Json): Json[] {
  const data = isObject(answer['result']) ? answer['result']['data'] : undefined
  return (Array.isArray(data) ? data : [])
    .flatMap((entry: unknown) => (isObject(entry) && Array.isArray(entry['hooks']) ? entry['hooks'] : []))
    .filter(isObject)
    .filter((hook) => hook['pluginId'] === idOf('codex'))
}

/** The last line with text, short enough for a card. */
function lastLine(text: string): string {
  const lines = stripVTControlCharacters(text).split(/[\r\n]+/)
  const line = lines.findLast((candidate) => candidate.trim() !== '')?.trim() ?? ''
  return line.length > 200 ? `${line.slice(0, 199)}…` : line
}

const ACTIVE_FILE = 'agents.json'

function loadActive(dir: string): Set<Agent> {
  try {
    const value = parseObject(readFileSync(join(dir, ACTIVE_FILE), 'utf8'))
    const names: unknown = value?.['version'] === 1 ? value['active'] : undefined
    return new Set((['claude', 'codex'] as const).filter((agent) => Array.isArray(names) && names.includes(agent)))
  } catch {
    return new Set()
  }
}

function saveActive(dir: string, active: Set<Agent>): void {
  replaceFile(dir, join(dir, ACTIVE_FILE), JSON.stringify({ version: 1, active: [...active].sort() }))
}

/** Leaves alone what is already right. */
function writeFiles(dataDir: string, folder: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const path = join(folder, name)
    try {
      if (readFileSync(path, 'utf8') === content) continue
    } catch {
      // Not there yet.
    }
    replaceFile(dataDir, path, content)
  }
}

/** The temporary file stays out of the plugins, where Codex would count it as a change. */
function replaceFile(dataDir: string, path: string, content: string): void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = join(dataDir, `agent-plugins.${process.pid}.tmp`)
  writeFileSync(temporary, content)
  renameSync(temporary, path)
}

/** Shorter than for a command: without an answer the state is only less precise. */
const TRUST_TIMEOUT_MS = 20_000
/** Only for that process: with remote control on, it would offer itself to the other devices of the person. */
const NO_REMOTE_CONTROL = { CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1' }
/** For a program to exit after its input is closed. */
const EXIT_MS = 2000
/** For the last output, when something left behind by the shell holds the pipes. */
const DRAIN_MS = 500

interface Output {
  /** Whether the shell got as far as the command. */
  started: boolean
  timedOut: boolean
  code: number | null
  /** Without what the shell printed before the command. */
  stdout: string
  stderr: string
}

/**
 * A conversation by lines of JSON. Called with null when the program is about to
 * start, then with each line. True ends it.
 */
type Talk = (line: string | null, send: (message: object) => void) => boolean

/**
 * Between single quotes, except for `'` and `\`, which fish also takes as an
 * escape there. This way every shell reads the same.
 */
const quote = (word: string) =>
  word.replace(/[^'\\]+|['\\]/g, (part) => (/['\\]/.test(part) ? `\\${part}` : `'${part}'`))

/** Agents are often installed by version managers set up in the shell's interactive startup files. */
function runInShell(words: string[], env: NodeJS.ProcessEnv, timeoutMs: number, talk?: Talk): Promise<Output> {
  const marker = `termo-${randomUUID()}`
  const mark = `printf '\\n%s\\n' ${marker}`
  // `exec` skips aliases and functions, as in a session.
  const script = `${mark}; ${mark} >&2; exec ${words.map(quote).join(' ')}`
  const after = (text: string) => {
    const at = text.indexOf(`\n${marker}\n`)
    return at < 0 ? undefined : text.slice(at + marker.length + 2)
  }

  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false
    // In a session of its own: an interactive shell would take the terminal that
    // the app was started from, and the whole group can be ended.
    const child = spawn(env['SHELL'] || '/bin/bash', ['-l', '-i', '-c', script], {
      env,
      cwd: env['HOME'] || homedir(),
      detached: true,
      stdio: [talk ? 'pipe' : 'ignore', 'pipe', 'pipe']
    })
    const endGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
      } catch {
        // It has just exited.
      }
    }
    const timers = [
      setTimeout(() => {
        timedOut = true
        endGroup()
      }, timeoutMs)
    ]
    const settle = (code: number | null) => {
      if (settled) return
      settled = true
      timers.forEach(clearTimeout)
      child.stdout?.destroy()
      child.stderr?.destroy()
      const printed = after(stdout)
      resolve({ started: printed !== undefined, timedOut, code, stdout: printed ?? '', stderr: after(stderr) ?? '' })
    }

    let taken = -1
    let ended = false
    const converse = () => {
      const printed = after(stdout)
      if (!talk || printed === undefined) return
      const send = (message: object) => child.stdin?.write(`${JSON.stringify(message)}\n`)
      if (taken < 0) {
        taken = 0
        ended = talk(null, send)
      }
      for (let end; !ended && (end = printed.indexOf('\n', taken)) >= 0; taken = end + 1) {
        ended = talk(printed.slice(taken, end), send)
      }
      if (!ended) return
      child.stdin?.end()
      timers.push(setTimeout(endGroup, EXIT_MS))
    }

    child.stdin?.on('error', () => {})
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk
      if (!ended) converse()
    })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => (stderr += chunk))
    child.on('error', () => settle(null))
    child.on('close', settle)
    child.on('exit', (code) => {
      // A launcher may be gone before the program that it started.
      if (talk) endGroup()
      timers.push(setTimeout(() => settle(code), DRAIN_MS))
    })
  })
}
