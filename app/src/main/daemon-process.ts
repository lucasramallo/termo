// Finds the engine, and starts it if nobody is listening.

import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { DaemonClient, type DaemonHandlers, DaemonError } from './daemon-client'

const RETRY_MS = 50

/** Where the engine listens. Must match `crates/termod/src/paths.rs`. */
export function endpointPath(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  uid: number = process.geteuid?.() ?? 0
): string {
  // Empty variables count as unset.
  const runtimeDir = env['TERMO_RUNTIME_DIR'] || undefined
  if (platform === 'win32') {
    const pipe = `\\\\.\\pipe\\termo-${env['USERNAME'] || 'default'}`
    return runtimeDir === undefined ? pipe : `${pipe}-${fnv1a64(runtimeDir)}`
  }
  // Not `path.join`, which would resolve `..` differently from the engine.
  const under = (base: string, name: string) => (base.endsWith('/') ? base + name : `${base}/${name}`)
  const xdg = env['XDG_RUNTIME_DIR']
  const dir = runtimeDir ?? (xdg ? under(xdg, 'termo') : under(env['TMPDIR'] || '/tmp', `termo-${uid}`))
  return under(dir, 'termod.sock')
}

function fnv1a64(text: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of Buffer.from(text)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return hash.toString(16).padStart(16, '0')
}

export function daemonPath(
  env: NodeJS.ProcessEnv,
  app: { packaged: boolean; devBinary: string; resourcesPath: string },
  platform: NodeJS.Platform = process.platform
): string {
  if (env['TERMO_DAEMON_BIN']) return env['TERMO_DAEMON_BIN']
  const suffix = platform === 'win32' ? '.exe' : ''
  return app.packaged ? join(app.resourcesPath, 'bin', `termod${suffix}`) : app.devBinary + suffix
}

export interface EnsureOptions {
  binary: string
  env: NodeJS.ProcessEnv
  handlers?: DaemonHandlers
  timeoutMs?: number
  /** Limit when an engine that is exiting still holds the lock: up to 5 s. */
  lockedTimeoutMs?: number
  /** Limit for systemd to give the engine its scope. */
  scopeTimeoutMs?: number
}

/** Connects to the engine, starting one that outlives this process if needed. */
export async function ensureDaemon(options: EnsureOptions): Promise<DaemonClient> {
  const { handlers, timeoutMs = 5000, lockedTimeoutMs = 8000, scopeTimeoutMs = 1000 } = options
  const env = engineEnv(options.env)
  // A bare name is looked up in PATH.
  const binary = basename(options.binary) === options.binary ? options.binary : resolve(options.binary)
  const endpoint = endpointPath(env)

  const start = Date.now()
  const startFailed = () => new DaemonError('connection_failed', `Não foi possível iniciar o motor (${binary}).`)
  let engine: Engine | undefined
  let inScope = hasUserManager(env)
  let foundLocked = false
  for (;;) {
    const remaining = () => start + (foundLocked ? lockedTimeoutMs : timeoutMs) - Date.now()
    try {
      return await DaemonClient.connect(endpoint, handlers, Math.max(remaining(), RETRY_MS))
    } catch (error) {
      if (!(error instanceof DaemonError) || error.code !== 'connection_failed') throw error
    }
    if (engine?.outcome === 'failed') {
      if (!inScope) throw startFailed()
      // Because of systemd or of the engine: without a scope it will be known.
      inScope = false
      engine = undefined
    }
    // It exits with 0 when another holds the lock. If that one is leaving,
    // nobody listens: try again.
    foundLocked ||= engine?.outcome === 'locked'
    if (remaining() <= 0) throw startFailed()
    if (!engine || engine.outcome === 'locked') engine = startEngine(binary, env, inScope)
    else if (inScope && Date.now() - engine.startedAt > scopeTimeoutMs) endIfWaiting(engine)
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  }
}

/** What the engine is started with, and where it is looked for. */
function engineEnv(from: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...from }
  delete env['ELECTRON_RUN_AS_NODE']
  // The engine runs in another directory: relative paths must mean the same there.
  for (const name of ['TERMO_RUNTIME_DIR', 'TERMO_DATA_DIR', 'XDG_RUNTIME_DIR', 'TMPDIR']) {
    if (env[name]) env[name] = resolve(env[name])
  }
  return env
}

/** Connects to an engine that is there or about to be, and never starts one. `goOn` is asked before each new try. */
export async function findDaemon(
  env: NodeJS.ProcessEnv,
  handlers: DaemonHandlers,
  timeoutMs: number,
  goOn: () => boolean = () => true
): Promise<DaemonClient> {
  const endpoint = endpointPath(engineEnv(env))
  const end = Date.now() + timeoutMs
  for (;;) {
    try {
      return await DaemonClient.connect(endpoint, handlers, Math.max(end - Date.now(), RETRY_MS))
    } catch (error) {
      if (Date.now() >= end || !(error instanceof DaemonError) || error.code !== 'connection_failed') throw error
      if (!goOn()) throw error
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  }
}

/** The build of the engine in a file, or undefined if it does not run or is from before there were builds. */
export function buildOf(binary: string, timeoutMs = 10_000): Promise<string | undefined> {
  // A bare name could be another program for the engine, which does not look it up.
  if (!isAbsolute(binary)) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    execFile(binary, ['build'], { timeout: timeoutMs, windowsHide: true }, (error, stdout) => {
      const build = stdout.trim()
      resolve(!error && /^[0-9a-f]{1,64}$/.test(build) ? build : undefined)
    })
  })
}

const notEnded = () => new DaemonError('update_failed', 'Não foi possível encerrar o motor anterior. Nada mudou.')

/**
 * Ends the engine of a connection, and its sessions with it. Fails if it goes on
 * running, or without touching anything if its process is not known for certain.
 */
export async function endDaemon(client: DaemonClient, env: NodeJS.ProcessEnv, timeoutMs = 10_000): Promise<void> {
  const { pid } = client
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) throw notEnded()
  // It answers now, so the process that has this number is still the one that gave it.
  await client.request('state')
  if (!client.alive || (process.platform === 'linux' && !holdsEndpoint(pid, endpointPath(engineEnv(env))))) {
    throw notEnded()
  }
  try {
    process.kill(pid, 'SIGTERM')
  } catch {
    throw notEnded()
  }
  const end = Date.now() + timeoutMs
  while (client.alive || isRunning(pid)) {
    if (Date.now() >= end) {
      // Without the connection it is already leaving, and the next one waits for the lock.
      if (client.alive) throw notEnded()
      return
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  }
}

export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Whether a process has the socket of the engine open. The number could be of another PID namespace. */
function holdsEndpoint(pid: number, endpoint: string): boolean {
  try {
    const sockets = new Set<string>()
    for (const line of readFileSync('/proc/net/unix', 'utf8').split('\n').slice(1)) {
      // Num RefCount Protocol Flags Type St Inode Path
      const [, inode, path] = /^\S+ \S+ \S+ \S+ \S+ \S+ +(\d+) (.*)$/.exec(line) ?? []
      if (path === endpoint) sockets.add(`socket:[${inode}]`)
    }
    return readdirSync(`/proc/${pid}/fd`).some((name) => {
      try {
        return sockets.has(readlinkSync(`/proc/${pid}/fd/${name}`))
      } catch {
        // Closed since it was listed.
        return false
      }
    })
  } catch {
    return false
  }
}

interface Engine {
  startedAt: number
  child?: ChildProcess
  outcome?: 'locked' | 'failed'
}

const SYSTEMD_RUN = 'systemd-run'

/**
 * Gives the engine a scope of its own and becomes it, with the same process id.
 * In the scope of the app, which the desktop makes, running out of memory in one
 * session would end everything. Logging out has to end it even if the user
 * manager goes on. An older systemd refuses what it does not know.
 */
const SCOPE_ARGS = [
  '--user',
  '--scope',
  '--collect',
  '--quiet',
  '--expand-environment=no',
  '--property=OOMPolicy=continue',
  '--property=PartOf=graphical-session.target',
  '--'
]

function hasUserManager(env: NodeJS.ProcessEnv): boolean {
  const runtimeDir = env['XDG_RUNTIME_DIR']
  return process.platform === 'linux' && !!runtimeDir && existsSync(join(runtimeDir, 'systemd', 'private'))
}

/** Ends a systemd-run that got no answer. Once it became the engine, it is left alone. */
function endIfWaiting({ child }: Engine): void {
  try {
    if (readFileSync(`/proc/${child?.pid}/comm`, 'utf8').trim() === SYSTEMD_RUN) child?.kill('SIGKILL')
  } catch {
    // It has just exited.
  }
}

/**
 * Detached and with no stream of ours, so that it does not die with the app. In
 * the home directory, so that it does not keep that of the app busy.
 */
function startEngine(binary: string, env: NodeJS.ProcessEnv, inScope: boolean): Engine {
  const engine: Engine = { startedAt: Date.now() }
  const [program, args] = inScope ? [SYSTEMD_RUN, [...SCOPE_ARGS, binary, 'serve']] : [binary, ['serve']]
  try {
    const child = spawn(program, args, {
      env,
      cwd: homedir(),
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    })
    engine.child = child
    child.on('error', () => (engine.outcome = 'failed'))
    child.on('exit', (code) => (engine.outcome = code === 0 ? 'locked' : 'failed'))
    child.unref()
  } catch {
    engine.outcome = 'failed'
  }
  return engine
}
