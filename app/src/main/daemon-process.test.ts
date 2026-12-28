import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, openSync, closeSync, readdirSync,readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { DaemonClient } from './daemon-client'
import { buildOf, daemonPath, endDaemon, endpointPath, ensureDaemon, findDaemon } from './daemon-process'
import { binary, failingBinary, isAlive, type Sandbox, sandbox, startEngine, unix, until } from './test-support/engine'

describe('endpointPath', () => {
  const unix = (env: NodeJS.ProcessEnv) => endpointPath(env, 'linux', 1000)

  it('follows the engine on Unix, taking empty variables as unset', () => {
    expect(unix({ TERMO_RUNTIME_DIR: '/a', XDG_RUNTIME_DIR: '/b' })).toBe('/a/termod.sock')
    expect(unix({ TERMO_RUNTIME_DIR: '', XDG_RUNTIME_DIR: '/run/user/1000' })).toBe('/run/user/1000/termo/termod.sock')
    expect(unix({ XDG_RUNTIME_DIR: '', TMPDIR: '/var/t/' })).toBe('/var/t/termo-1000/termod.sock')
    // Not TMP or TEMP: the engine does not look at them.
    expect(unix({ TMPDIR: '', TMP: '/x', TEMP: '/y' })).toBe('/tmp/termo-1000/termod.sock')
    expect(unix({ TERMO_RUNTIME_DIR: 'a/../b' })).toBe('a/../b/termod.sock')
  })

  it('names the Windows pipe like the engine', () => {
    const pipe = (env: NodeJS.ProcessEnv) => endpointPath(env, 'win32', 0)
    expect(pipe({ USERNAME: 'ana' })).toBe('\\\\.\\pipe\\termo-ana')
    expect(pipe({ USERNAME: 'ana', TERMO_RUNTIME_DIR: 'foobar' })).toBe('\\\\.\\pipe\\termo-ana-85944171f73967e8')
    expect(pipe({ USERNAME: '', TERMO_RUNTIME_DIR: '' })).toBe('\\\\.\\pipe\\termo-default')
  })
})

describe('daemonPath', () => {
  const places = { devBinary: '/repo/target/debug/termod', resourcesPath: '/opt/termo/resources' }

  it('prefers the variable, then the build of the repository or the packaged one', () => {
    expect(daemonPath({ TERMO_DAEMON_BIN: '/x' }, { ...places, packaged: true }, 'linux')).toBe('/x')
    expect(daemonPath({ TERMO_DAEMON_BIN: '' }, { ...places, packaged: false }, 'linux')).toBe(places.devBinary)
    expect(daemonPath({}, { ...places, packaged: true }, 'linux')).toBe(join(places.resourcesPath, 'bin', 'termod'))
    expect(daemonPath({}, { ...places, packaged: true }, 'win32')).toBe(join(places.resourcesPath, 'bin', 'termod.exe'))
  })
})

const support = (file: string) => join(import.meta.dirname, 'test-support', file)
/** A Node process that starts the engine as the app does. */
// A URL, or Windows would take the drive letter for a protocol.
const starterArgs = ['--import', pathToFileURL(support('ts-resolve.mjs')).href, support('starter.ts'), binary]

describe('ensureDaemon', () => {
  let box: Sandbox
  let clients: DaemonClient[]

  beforeEach(() => {
    box = sandbox()
    clients = []
  })

  afterEach(async () => {
    for (const client of clients) client.close()
    await box.dispose()
  })

  async function ensure(options: Partial<Parameters<typeof ensureDaemon>[0]> = {}): Promise<DaemonClient> {
    const client = await ensureDaemon({ binary, env: box.env, ...options })
    clients.push(client)
    box.track(client.pid)
    return client
  }

  // The tests that put a shell script in the place of the engine only run on
  // Unix: on Windows Node starts no script without a shell, which the app does
  // not use.
  function script(body: string): string {
    const path = join(box.root, 'fake-termod')
    writeFileSync(path, `#!/bin/sh\n${body}\n`)
    chmodSync(path, 0o755)
    return path
  }

  it('starts an engine and reuses it afterwards', async () => {
    const first = await ensure()
    const second = await ensure()
    expect(second.pid).toBe(first.pid)
    expect(isAlive(first.pid)).toBe(true)
  })

  it.runIf(process.platform === 'linux')('starts the engine in the home directory, not in that of the app', async () => {
    const { pid } = await ensure()
    expect(readlinkSync(`/proc/${pid}/cwd`)).toBe(realpathSync(homedir()))
  })

  it.runIf(unix)('takes relative paths from the directory of the app', async () => {
    const here = (path: string) => relative(process.cwd(), path)
    const env = { ...box.env, TERMO_RUNTIME_DIR: here(join(box.root, 'run')), TERMO_DATA_DIR: here(join(box.root, 'data')) }
    const client = await ensure({ binary: here(binary), env })
    expect(existsSync(join(box.root, 'run', 'termod.sock'))).toBe(true)
    await client.request('project.add', { path: box.root })
    expect(readdirSync(join(box.root, 'data'))).toContain('projects.json')
  })

  it('reuses an engine it did not start', async () => {
    const pid = await startEngine(box)
    expect((await ensure({ binary: failingBinary })).pid).toBe(pid)
  })

  it.runIf(unix)('does not pass ELECTRON_RUN_AS_NODE to the engine', async () => {
    const dump = join(box.root, 'env')
    const path = script(`env > ${dump}\nexec ${binary} "$@"`)
    await ensure({ binary: path, env: { ...box.env, ELECTRON_RUN_AS_NODE: '1', MARK: 'kept' } })
    const seen = readFileSync(dump, 'utf8')
    expect(seen).toContain('MARK=kept')
    expect(seen).not.toContain('ELECTRON_RUN_AS_NODE')
  })

  it.runIf(process.platform === 'linux')('keeps the descriptors of the app from the engine', async () => {
    // Like Chromium, whose descriptors are not closed on exec. Node sets that on
    // those it inherits, but stops at a gap above 15.
    const path = join(box.root, 'held-by-the-app')
    const held = openSync(path, 'w')
    const starter = spawn(process.execPath, starterArgs, {
      env: box.env,
      stdio: ['ignore', 'pipe', 'inherit', ...Array<'ignore'>(27).fill('ignore'), held]
    })
    closeSync(held)
    let printed = ''
    starter.stdout!.on('data', (chunk) => (printed += chunk))
    try {
      await until(() => printed.includes('\n'), 'the pid of the engine')
      const pid = Number(printed)
      box.track(pid)
      const targets = readdirSync(`/proc/${pid}/fd`).map((fd) => readlinkSync(`/proc/${pid}/fd/${fd}`))
      expect(targets).not.toContain(path)
    } finally {
      starter.kill('SIGKILL')
    }
  })

  it.runIf(unix)('starts the engine again when the first one found the lock still held', async () => {
    const marker = join(box.root, 'ran')
    const path = script(`if [ -e ${marker} ]; then exec ${binary} "$@"; fi\n: > ${marker}\nexit 0`)
    await ensure({ binary: path })
    expect(existsSync(marker)).toBe(true)
  })

  it.runIf(unix)('waits longer when the started engine keeps finding the lock held', async () => {
    const path = script('exit 0')
    const start = Date.now()
    await expect(ensure({ binary: path, timeoutMs: 200, lockedTimeoutMs: 600 })).rejects.toMatchObject({
      code: 'connection_failed'
    })
    expect(Date.now() - start).toBeGreaterThanOrEqual(600)
  })

  it.runIf(unix)('gives up after the limit on an engine that never listens', async () => {
    const path = script('exec sleep 1')
    await expect(ensure({ binary: path, timeoutMs: 200 })).rejects.toMatchObject({ code: 'connection_failed' })
  })

  it.each([
    ['fails', failingBinary],
    ['does not exist', '/nonexistent/termod']
  ])('fails at once when the binary %s', async (_, path) => {
    await expect(ensure({ binary: path })).rejects.toMatchObject({
      code: 'connection_failed',
      message: expect.stringContaining('Não foi possível iniciar o motor')
    })
  })

  // Never the real one: a stand-in, seen only through the PATH of the engine.
  describe.runIf(process.platform === 'linux')('with a systemd user manager', () => {
    const calls = () => readFileSync(join(box.root, 'calls'), 'utf8').trim().split('\n')
    const starts = () => readFileSync(join(box.root, 'starts'), 'utf8').trim().split('\n').length
    const runCommand = 'while [ "$1" != -- ]; do shift; done; shift; exec "$@"'

    function withSystemd(body: string): NodeJS.ProcessEnv {
      const bin = join(box.root, 'bin')
      mkdirSync(bin)
      writeFileSync(join(bin, 'systemd-run'), `#!/bin/sh\necho "$*" >> ${join(box.root, 'calls')}\n${body}\n`)
      chmodSync(join(bin, 'systemd-run'), 0o755)
      mkdirSync(join(box.root, 'xdg', 'systemd'), { recursive: true })
      writeFileSync(join(box.root, 'xdg', 'systemd', 'private'), '')
      return { ...box.env, PATH: `${bin}:${box.env['PATH']}`, XDG_RUNTIME_DIR: join(box.root, 'xdg') }
    }
    /** An engine that counts how many times it was started. */
    const counted = (before = '') => script(`echo x >> ${join(box.root, 'starts')}\n${before}\nexec ${binary} "$@"`)

    it('starts the engine in a scope of its own', async () => {
      await ensure({ binary: counted(), env: withSystemd(runCommand) })
      expect(calls()).toEqual([
        '--user --scope --collect --quiet --expand-environment=no --property=OOMPolicy=continue ' +
          `--property=PartOf=graphical-session.target -- ${join(box.root, 'fake-termod')} serve`
      ])
      expect(starts()).toBe(1)
    })

    it('starts it directly, at once, when the scope is refused', async () => {
      const start = Date.now()
      const scopeTimeoutMs = 30_000
      await ensure({ binary: counted(), env: withSystemd('exit 1'), scopeTimeoutMs })
      expect(Date.now() - start).toBeLessThan(scopeTimeoutMs / 3)
      expect([calls().length, starts()]).toEqual([1, 1])
    })

    it('starts it directly when systemd-run does not answer, and ends that one', async () => {
      const env = withSystemd(`echo $$ > ${join(box.root, 'pid')}\nwhile :; do sleep 0.05; done`)
      await ensure({ binary: counted(), env, scopeTimeoutMs: 200 })
      expect([calls().length, starts()]).toEqual([1, 1])
      expect(isAlive(Number(readFileSync(join(box.root, 'pid'), 'utf8')))).toBe(false)
    })

    it('waits for an engine that is slow within its scope', async () => {
      const path = counted('sleep 0.6')
      await ensure({ binary: path, env: withSystemd(runCommand), scopeTimeoutMs: 200 })
      expect(starts()).toBe(1)
    })

    it('starts it again in a scope when the first one found the lock still held', async () => {
      const marker = join(box.root, 'ran')
      const path = script(`if [ -e ${marker} ]; then exec ${binary} "$@"; fi\n: > ${marker}\nexit 0`)
      await ensure({ binary: path, env: withSystemd(runCommand) })
      expect(calls()).toHaveLength(2)
    })

    it('fails at once when the binary fails in both ways', async () => {
      const env = withSystemd(runCommand)
      await expect(ensure({ binary: failingBinary, env })).rejects.toMatchObject({ code: 'connection_failed' })
      expect(calls()).toHaveLength(1)
    })

    it('does without what is missing', async () => {
      const env = withSystemd(runCommand)
      await ensure({ binary: counted(), env: { ...env, XDG_RUNTIME_DIR: box.root } })
      expect(existsSync(join(box.root, 'calls'))).toBe(false)
      const other = { TERMO_RUNTIME_DIR: join(box.root, 'run2'), TERMO_DATA_DIR: join(box.root, 'data2') }
      await ensure({ env: { ...env, ...other, PATH: '/nonexistent' } })
      expect(existsSync(join(box.root, 'calls'))).toBe(false)
    })
  })

  it('leaves an engine that survives the process that started it', async () => {
    const starter = spawn(process.execPath, starterArgs, {
      env: box.env,
      stdio: ['ignore', 'pipe', 'inherit'],
      detached: true
    })
    let printed = ''
    starter.stdout!.on('data', (chunk) => (printed += chunk))
    try {
      await until(() => printed.includes('\n'), 'the pid of the engine')
      const pid = Number(printed)
      box.track(pid)
      // The whole group, as when a terminal or a session manager ends the app.
      // Windows has no process group to signal: only the starter ends there.
      const exited = new Promise((resolve) => starter.once('exit', resolve))
      if (unix) process.kill(-starter.pid!, 'SIGKILL')
      else starter.kill('SIGKILL')
      await exited
      expect((await ensure({ binary: failingBinary })).pid).toBe(pid)
    } finally {
      starter.kill('SIGKILL')
    }
  })
})

describe('an engine that is running', () => {
  let box: Sandbox

  beforeEach(() => (box = sandbox()))
  afterEach(() => box.dispose())

  it('is found, and never started', async () => {
    await expect(findDaemon(box.env, {}, 200)).rejects.toMatchObject({ code: 'connection_failed' })
    const finding = findDaemon(box.env, {}, 5000)
    const pid = await startEngine(box)
    const client = await finding
    expect(client.pid).toBe(pid)
    client.close()
  })

  it.runIf(unix)('is ended, with its process', async () => {
    const pid = await startEngine(box)
    const client = await findDaemon(box.env, {}, 1000)
    await endDaemon(client, box.env)
    expect([client.alive, isAlive(pid)]).toEqual([false, false])
  })

  it.runIf(process.platform === 'linux')('is not ended by the number of another process', async () => {
    const pid = await startEngine(box)
    const client = await findDaemon(box.env, {}, 1000)
    const other = spawn('sleep', ['60'])
    try {
      for (const wrong of [other.pid!, 0, 1, -1, process.pid, NaN]) {
        client.pid = wrong
        await expect(endDaemon(client, box.env)).rejects.toMatchObject({ code: 'update_failed' })
      }
      expect([isAlive(other.pid!), isAlive(pid), client.alive]).toEqual([true, true, true])
    } finally {
      other.kill('SIGKILL')
      client.close()
    }
  })

  it('has a build that only a program that works tells', async () => {
    await expect(buildOf(binary)).resolves.toMatch(/^[0-9a-f]+$/)
    await expect(buildOf(failingBinary)).resolves.toBeUndefined()
    await expect(buildOf(join(box.root, 'missing'))).resolves.toBeUndefined()
    await expect(buildOf('termod')).resolves.toBeUndefined()
  })
})
