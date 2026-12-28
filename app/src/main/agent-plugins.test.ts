import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '../shared/protocol'
import { type Agent, createAgentPlugins, PLUGIN_VERSIONS, pluginFiles, reportingAgent } from './agent-plugins'
import { isAlive, unix, until } from './test-support/engine'
import { FAKE_AGENT } from './test-support/fake-agent'

it('takes for a notice of the hooks only the status of an agent that runs', () => {
  const agent = { name: 'codex', status: 'working', since: 1, detail: null } as const
  const updated = (change: Partial<Session>) =>
    reportingAgent({ event: 'session.updated', data: { id: 1, status: 'running', ...change } as Session })
  expect(updated({ agent })).toBe('codex')
  // Opened by Termo, and it exited with an error.
  expect(updated({ agent: { ...agent, status: 'failed' } })).toBeUndefined()
  expect(updated({ agent, status: 'exited' })).toBeUndefined()
  expect(updated({ agent: null })).toBeUndefined()
  expect(updated({})).toBeUndefined()
  expect(reportingAgent({ event: 'session.attention', data: { id: 1, status: 'needs' } })).toBeUndefined()
})

describe('the files of the plugins', () => {
  const common = [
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
  const claudeOnly = [
    'PostToolUseFailure',
    'PermissionDenied',
    'Notification',
    'Elicitation',
    'ElicitationResult',
    'StopFailure'
  ]

  it.each<[Agent, string[]]>([
    ['claude', [...common, ...claudeOnly]],
    ['codex', common]
  ])('have exactly the planned hooks for %s', (agent, events) => {
    const { hooks, modules } = JSON.parse(pluginFiles(agent)['termo-status/hooks/hooks.json']!)
    expect(modules).toEqual(agent === 'claude' ? ['./limits.js'] : undefined)
    expect(Object.keys(hooks)).toEqual(events)
    for (const event of events) {
      const command = `sh -c 'test -z "$TERMO_HOOK" || "$TERMO_HOOK" hook ${agent} 2>/dev/null || true'`
      const group = { hooks: [{ type: 'command', command, timeout: 1 }] }
      expect(hooks[event]).toEqual([event === 'Notification' ? { matcher: 'permission_prompt', ...group } : group])
    }
  })

  it('change only with the version, since Codex asks for a new approval', () => {
    const digest = (agent: Agent) => createHash('sha256').update(JSON.stringify(pluginFiles(agent))).digest('hex')
    // If this fails, everybody will have to approve the hooks again in `/hooks`.
    // If that is intended, change the one in PLUGIN_VERSIONS too, or nobody gets the update.
    expect([PLUGIN_VERSIONS, digest('claude'), digest('codex')]).toEqual([
      { claude: '1.1.0', codex: '1.0.0' },
      '783a169fb59b18f85540a23636de59524ea6dad71272ba4a1c3c235c05c82c10',
      'a80d315a1aff08f68cf2c8b1db760f1b7407e34aa391fbbf6e3d2aa6d1e1bd1b'
    ])
  })
})

interface Call {
  agent: Agent
  args: string[]
  env: Record<string, string>
  cwd: string
  stdin: boolean
}

describe.runIf(unix)('createAgentPlugins', () => {
  let home: string
  let dataDir: string
  let env: Record<string, string>

  const lines = <T>(file: string): T[] =>
    existsSync(join(home, file))
      ? readFileSync(join(home, file), 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line))
      : []
  const calls = (agent: Agent) =>
    lines<Call>('calls')
      .filter((call) => call.agent === agent)
      .map(({ args }) => args.join(' '))
  const changes = (agent: Agent) => calls(agent).filter((call) => !call.startsWith('plugin list ') && call !== 'app-server')
  const forget = () => rmSync(join(home, 'calls'), { force: true })
  const behave = (behavior: object) => writeFileSync(join(home, 'behave'), JSON.stringify(behavior))
  const state = (agent: Agent) => JSON.parse(readFileSync(join(home, `state-${agent}`), 'utf8'))
  const setState = (agent: Agent, value: object) => writeFileSync(join(home, `state-${agent}`), JSON.stringify(value))
  const folder = (agent: Agent) => join(dataDir, 'agent-plugins', agent)
  const plugins = (options: Partial<Parameters<typeof createAgentPlugins>[0]> = {}) =>
    createAgentPlugins({ dataDir, env, ...options })
  const ok = { ok: true, value: undefined }

  function addAgent(agent: Agent): void {
    writeFileSync(join(home, 'bin', agent), FAKE_AGENT)
    chmodSync(join(home, 'bin', agent), 0o755)
  }

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'termo-test-'))
    dataDir = join(home, 'data')
    mkdirSync(join(home, 'bin'))
    // Only the login shell finds the fake agents. The real ones must not be found.
    for (const real of ['/usr/bin/claude', '/usr/bin/codex', '/bin/claude', '/bin/codex']) {
      if (existsSync(real)) throw new Error(`the tests could run a real agent: ${real}`)
    }
    const profile = `echo noise from the shell\necho noise >&2\nPATH='${join(home, 'bin')}'\n`
    writeFileSync(join(home, '.bash_profile'), profile)
    env = {
      SHELL: '/bin/bash',
      PATH: '/usr/bin:/bin',
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, 'claude'),
      CODEX_HOME: join(home, 'codex')
    }
    behave({})
    addAgent('claude')
    addAgent('codex')
  })

  afterEach(() => {
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  it('installs, tells when it works, and removes', async () => {
    const agents = plugins()
    expect(await agents.states()).toEqual({ claude: 'available', codex: 'available' })
    expect(await Promise.all([agents.install('claude'), agents.install('codex')])).toEqual([ok, ok])
    expect(changes('claude')).toEqual([
      `plugin marketplace add ${folder('claude')}`,
      'plugin install termo-status@termo'
    ])
    expect(changes('codex')).toEqual([`plugin marketplace add ${folder('codex')}`, 'plugin add termo-status@termo'])
    expect(await agents.states()).toEqual({ claude: 'installed', codex: 'installed' })

    agents.markActive('claude')
    expect(await agents.states()).toEqual({ claude: 'active', codex: 'installed' })
    // Also after the app is opened again.
    expect(await plugins().states()).toEqual({ claude: 'active', codex: 'installed' })

    forget()
    expect(await Promise.all([agents.remove('claude'), agents.remove('codex')])).toEqual([ok, ok])
    expect(changes('claude')).toEqual(['plugin uninstall termo-status@termo', 'plugin marketplace remove termo'])
    expect(changes('codex')).toEqual(['plugin remove termo-status@termo', 'plugin marketplace remove termo'])
    expect(await agents.states()).toEqual({ claude: 'available', codex: 'available' })

    // It has to be seen working again.
    await agents.install('claude')
    expect((await agents.states()).claude).toBe('installed')
  })

  it('writes exactly the files of the plugins, and only those that differ', async () => {
    const agents = plugins()
    await agents.install('codex')
    const names = Object.keys(pluginFiles('codex'))
    const written = readdirSync(folder('codex'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    expect(written).toHaveLength(names.length)
    const read = () => names.map((name) => readFileSync(join(folder('codex'), name), 'utf8'))
    const inodes = () => names.map((name) => statSync(join(folder('codex'), name)).ino)
    expect(read()).toEqual(Object.values(pluginFiles('codex')))

    const before = inodes()
    await agents.install('codex')
    expect(inodes()).toEqual(before)
    writeFileSync(join(folder('codex'), names[0]!), 'changed')
    await agents.install('codex')
    expect(read()).toEqual(Object.values(pluginFiles('codex')))
    expect(readdirSync(dataDir)).toEqual(['agent-plugins'])
  })

  it('installs again without harm', async () => {
    const agents = plugins()
    for (const agent of ['claude', 'codex'] as const) {
      await agents.install(agent)
      agents.markActive(agent)
      expect(await agents.install(agent)).toEqual(ok)
    }
    expect(await agents.states()).toEqual({ claude: 'active', codex: 'active' })
  })

  it('updates another version', async () => {
    const agents = plugins()
    for (const agent of ['claude', 'codex'] as const) {
      await agents.install(agent)
      setState(agent, { ...state(agent), plugin: { version: '0.9.0', enabled: true } })
    }
    expect(await agents.states()).toEqual({ claude: 'outdated', codex: 'outdated' })
    forget()
    expect(await Promise.all([agents.install('claude'), agents.install('codex')])).toEqual([ok, ok])
    expect(changes('claude')).toContain('plugin update termo-status@termo')
    expect(changes('codex')).toContain('plugin add termo-status@termo')
    expect(await agents.states()).toEqual({ claude: 'installed', codex: 'installed' })
  })

  it('takes the place of a plugin from another data directory', async () => {
    const old = plugins({ dataDir: join(home, 'old') })
    await Promise.all([old.install('claude'), old.install('codex')])
    const agents = plugins()
    expect((await agents.states()).claude).toBe('outdated')
    expect(await Promise.all([agents.install('claude'), agents.install('codex')])).toEqual([ok, ok])
    expect([state('claude').marketplace, state('codex').marketplace]).toEqual([folder('claude'), folder('codex')])
    expect((await agents.states()).claude).toBe('installed')
  })

  it('knows its folder through a link', async () => {
    mkdirSync(join(home, 'real'))
    symlinkSync(join(home, 'real'), dataDir)
    await plugins({ dataDir: join(home, 'real') }).install('claude')
    expect((await plugins().states()).claude).toBe('installed')
  })

  it('takes a disabled plugin as one to install, and enables it', async () => {
    const agents = plugins()
    for (const agent of ['claude', 'codex'] as const) {
      await agents.install(agent)
      agents.markActive(agent)
      setState(agent, { ...state(agent), plugin: { ...state(agent).plugin, enabled: false } })
    }
    expect(await agents.states()).toEqual({ claude: 'available', codex: 'available' })
    expect(await Promise.all([agents.install('claude'), agents.install('codex')])).toEqual([ok, ok])
    expect(await agents.states()).toEqual({ claude: 'installed', codex: 'installed' })
  })

  it('does not make Codex download its catalog', async () => {
    const agents = plugins()
    await agents.install('codex')
    await agents.states()
    await agents.remove('codex')
    const lists = calls('codex').filter((call) => call.startsWith('plugin list'))
    expect(new Set(lists)).toEqual(new Set(['plugin list --marketplace termo --json']))
  })

  it('leaves alone a plugin that is only in a project', async () => {
    const list = [{ id: 'termo-status@termo', version: PLUGIN_VERSIONS.claude, scope: 'project', enabled: true }]
    behave({ print: { 'plugin list --json': JSON.stringify(list) } })
    expect((await plugins().states()).claude).toBe('available')
  })

  it.each(['untrusted', 'modified'])('asks for approval while a hook in Codex is %s', async (trust) => {
    const agents = plugins()
    await agents.install('codex')
    agents.markActive('codex')
    behave({ trust })
    expect((await agents.states()).codex).toBe('needs-approval')
    behave({})
    expect((await agents.states()).codex).toBe('active')
    // Asks, and never approves.
    expect(new Set(lines('requests'))).toEqual(new Set(['initialize', 'initialized', 'hooks/list']))
    expect(lines<number>('servers').filter(isAlive)).toEqual([])
  })

  describe('the limits of Codex', () => {
    const window = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null) => ({
      usedPercent,
      windowDurationMins,
      resetsAt
    })
    const answer = async (limits: unknown) => {
      const agents = plugins()
      await agents.install('codex')
      behave({ limits })
      return agents.codexLimits()
    }

    it('are what Codex answers, asked by a process of its own that ends', async () => {
      const rateLimits = { limitId: 'codex', primary: window(25, 300, 1_800_000_000), secondary: window(40, 10080, null) }
      expect(await answer({ result: { rateLimits, rateLimitsByLimitId: null } })).toEqual({
        status: 'read',
        windows: [
          { kind: 'primary', minutes: 300, percentUsed: 25, resetsAt: 1_800_000_000_000 },
          { kind: 'secondary', minutes: 10080, percentUsed: 40, resetsAt: null }
        ]
      })
      expect(lines('requests')).toEqual(['initialize', 'initialized', 'account/rateLimits/read'])
      expect(lines<number>('servers').filter(isAlive)).toEqual([])
    })

    it('are not available when Codex refuses, and otherwise failed', async () => {
      const refused = [
        'codex account authentication required to read rate limits',
        'chatgpt authentication required to read rate limits',
        'Invalid request: unknown variant `account/rateLimits/read`'
      ]
      for (const message of refused) {
        expect(await answer({ error: { code: -32600, message } })).toEqual({ status: 'unavailable' })
      }
      expect(await answer({ error: { code: -32603, message: 'failed to fetch codex rate limits' } })).toEqual({
        status: 'failed'
      })
      expect(await answer('exit')).toEqual({ status: 'failed' })
    })

    it('fail when the time is over, and nothing is left running', async () => {
      const agents = plugins({ timeoutMs: 5000 })
      await agents.install('codex')
      behave({ limits: 'silent' })
      expect(await agents.codexLimits()).toEqual({ status: 'failed' })
      const servers = lines<number>('servers')
      expect(servers).toHaveLength(1)
      await until(() => !isAlive(servers[0]!), 'the server to end')
    })

    it('are not asked for without the plugin', async () => {
      const agents = plugins()
      expect(await agents.codexLimits()).toEqual({ status: 'off' })
      await agents.install('codex')
      setState('codex', { ...state('codex'), plugin: { ...state('codex').plugin, enabled: false } })
      expect(await agents.codexLimits()).toEqual({ status: 'off' })
      rmSync(join(home, 'bin', 'codex'))
      expect(await agents.codexLimits()).toEqual({ status: 'off' })
      expect(await plugins({ platform: 'win32' }).codexLimits()).toEqual({ status: 'off' })
      expect(lines('servers')).toEqual([])
    })
  })

  it('ends a Codex that does not tell about the hooks', async () => {
    const agents = plugins({ timeoutMs: 5000 })
    await agents.install('codex')
    behave({ trust: 'silent' })
    expect((await agents.states()).codex).toBe('installed')
    const servers = lines<number>('servers')
    expect(servers).toHaveLength(1)
    await until(() => !isAlive(servers[0]!), 'the server to end')
  })

  it('tells when an agent does not exist', async () => {
    rmSync(join(home, 'bin', 'codex'))
    const agents = plugins()
    expect(await agents.states()).toEqual({ claude: 'available', codex: 'absent' })
    const missing = { ok: false, code: 'agent_not_found', message: 'O Codex não foi encontrado.' }
    expect(await agents.install('codex')).toEqual(missing)
    expect(await agents.remove('codex')).toEqual(missing)
    expect(existsSync(folder('codex'))).toBe(false)
  })

  it('gives the last line of the error of the agent, without colors', async () => {
    const text = `starting\n\u001b[31m✘ Failed: no space left\u001b[0m  \n\n`
    behave({ fail: { 'plugin install termo-status@termo': text } })
    const agents = plugins()
    expect(await agents.install('claude')).toEqual({
      ok: false,
      code: 'agent_failed',
      message: 'Erro do Claude Code: ✘ Failed: no space left'
    })
    behave({ fail: { 'plugin install termo-status@termo': 'x'.repeat(5000) } })
    const long = await agents.install('claude')
    expect(!long.ok && long.message.length).toBeLessThan(250)
    behave({})
    expect(await agents.install('claude')).toEqual(ok)
  })

  it('does not take a success for granted', async () => {
    behave({ print: { 'plugin add termo-status@termo': 'done' } })
    expect(await plugins().install('codex')).toMatchObject({ ok: false, code: 'not_confirmed' })
  })

  it('tells when the files cannot be written', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    writeFileSync(join(home, 'file'), '')
    const agents = plugins({ dataDir: join(home, 'file') })
    expect(await agents.install('claude')).toMatchObject({ ok: false, code: 'write_failed' })
    expect(changes('claude')).toEqual([])
    // It still counts until the app is closed.
    expect(() => agents.markActive('claude')).not.toThrow()
  })

  it('ends everything that a command started when the time is over', async () => {
    behave({ hang: 'plugin install termo-status@termo' })
    const result = await plugins({ timeoutMs: 5000 }).install('claude')
    expect(result).toEqual({ ok: false, code: 'timeout', message: 'O Claude Code não respondeu em 5 segundos.' })
    const [pids] = lines<number[]>('hung')
    expect(pids).toHaveLength(2)
    await until(() => !pids!.some(isAlive), 'the processes to end')
  })

  it('keeps what it knew when the agent does not answer', async () => {
    const agents = plugins()
    await agents.install('claude')
    agents.markActive('claude')
    behave({ fail: { 'plugin list --json': 'busy', 'plugin list --marketplace termo --json': 'busy' } })
    expect(await agents.states()).toEqual({ claude: 'active', codex: 'available' })
    behave({ print: { 'plugin list --json': 'not json' } })
    expect(await agents.states()).toEqual({ claude: 'active', codex: 'available' })
    behave({})
    expect((await agents.states()).claude).toBe('active')
  })

  it('removes what is left of a half done installation, or nothing', async () => {
    const agents = plugins()
    behave({ fail: { 'plugin install termo-status@termo': 'no' } })
    await agents.install('claude')
    behave({})
    expect(await agents.remove('claude')).toEqual(ok)
    expect(state('claude')).toEqual({})
    expect(await Promise.all([agents.remove('claude'), agents.remove('codex')])).toEqual([ok, ok])
    behave({ fail: { 'plugin marketplace remove termo': 'Permission denied' } })
    expect(await agents.remove('claude')).toMatchObject({ ok: false, message: 'Erro do Claude Code: Permission denied' })
  })

  it('takes a folder with spaces, quotes and backslashes', async () => {
    dataDir = join(home, `it's a "dir" \\' $HOME \\`)
    const agents = plugins()
    expect(await Promise.all([agents.install('claude'), agents.install('codex')])).toEqual([ok, ok])
    expect([state('claude').marketplace, state('codex').marketplace]).toEqual([folder('claude'), folder('codex')])
  })

  it('installs once for a double click', async () => {
    const agents = plugins()
    const clicks = [agents.install('claude'), agents.install('claude'), agents.install('claude')]
    expect(await Promise.all(clicks)).toEqual([ok, ok, ok])
    expect(changes('claude').filter((call) => call.startsWith('plugin install'))).toHaveLength(1)
  })

  it('does one thing at a time with an agent, in order', async () => {
    const agents = plugins()
    const results = await Promise.all([agents.install('claude'), agents.remove('claude'), agents.states()])
    expect(results[1]).toEqual(ok)
    expect(results[2].claude).toBe('available')
    expect(changes('claude').at(-1)).toBe('plugin marketplace remove termo')
  })

  it('asks both agents at the same time', async () => {
    behave({ meet: true })
    expect(await plugins().states()).toEqual({ claude: 'available', codex: 'available' })
  })

  it('gives the commands the environment of the app without the variables of Termo', async () => {
    env = { ...env, TERMO_SESSION_KEY: 'x', TERMO_DATA_DIR: 'y', CUSTOM: 'kept' }
    await plugins().states()
    const [call] = lines<Call>('calls')
    expect(Object.keys(call!.env).filter((name) => name.startsWith('TERMO_'))).toEqual([])
    expect(call!.env).toMatchObject({ CUSTOM: 'kept', CODEX_HOME: join(home, 'codex') })
    expect(call!.stdin).toBe(true)
  })

  it('does not wait for what the startup files of the shell leave running', async () => {
    const left = join(home, 'left')
    writeFileSync(join(home, '.bash_profile'), `/bin/sleep 30 &\necho $! > '${left}'\nPATH='${join(home, 'bin')}'\n`)
    rmSync(join(home, 'bin', 'codex'))
    const start = Date.now()
    try {
      expect((await plugins().states()).claude).toBe('available')
      expect(Date.now() - start).toBeLessThan(10_000)
    } finally {
      process.kill(Number(readFileSync(left, 'utf8')))
    }
  })

  it('tells when the shell does not run commands', async () => {
    const agents = plugins({ env: { ...env, SHELL: '/nonexistent/shell' } })
    expect(await agents.states()).toEqual({ claude: 'absent', codex: 'absent' })
    expect(await agents.install('claude')).toMatchObject({ ok: false, code: 'shell_failed' })
  })

  it('takes an invalid agents.json as none', async () => {
    const agents = plugins()
    await agents.install('claude')
    writeFileSync(join(dataDir, 'agents.json'), '{"version":1,"active":"claude"}')
    expect((await plugins().states()).claude).toBe('installed')
  })

  it('runs nothing on Windows', async () => {
    const agents = plugins({ platform: 'win32' })
    expect(await agents.states()).toEqual({ claude: 'absent', codex: 'absent' })
    expect(await agents.install('claude')).toMatchObject({ ok: false, code: 'unsupported' })
    expect(lines('calls')).toEqual([])
  })
})
