// Finds the engine, and starts it if nobody is listening.

import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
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
  const env = { ...options.env }
  delete env['ELECTRON_RUN_AS_NODE']
  // The engine runs in another directory: relative paths must mean the same there.
  for (const name of ['TERMO_RUNTIME_DIR', 'TERMO_DATA_DIR', 'XDG_RUNTIME_DIR', 'TMPDIR']) {
    if (env[name]) env[name] = resolve(env[name])
  }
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
