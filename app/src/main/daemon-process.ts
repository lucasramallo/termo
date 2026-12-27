// Finds the engine, and starts it if nobody is listening.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { DaemonClient, type DaemonHandlers, DaemonError } from './daemon-client'

const RETRY_MS = 50

const BASH = '/bin/bash'
/**
 * Chromium leaves descriptors open across exec, and Node cannot close them in a
 * child. Bash closes all but the standard ones and becomes the engine.
 */
const CLOSE_AND_EXEC =
  'for path in /dev/fd/*; do fd=${path##*/}; if ((fd > 2)); then eval "exec $fd>&-"; fi; done; exec "$0" "$@"'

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
}

/** Connects to the engine, starting one that outlives this process if needed. */
export async function ensureDaemon(options: EnsureOptions): Promise<DaemonClient> {
  const { binary, handlers, timeoutMs = 5000, lockedTimeoutMs = 8000 } = options
  const env = { ...options.env }
  delete env['ELECTRON_RUN_AS_NODE']
  // The engine would take an empty TMPDIR as a relative directory.
  if (env['TMPDIR'] === '') delete env['TMPDIR']
  const endpoint = endpointPath(env)

  const start = Date.now()
  const startFailed = () => new DaemonError('connection_failed', `Não foi possível iniciar o motor (${binary}).`)
  let engine: Engine | undefined
  let foundLocked = false
  for (;;) {
    const remaining = () => start + (foundLocked ? lockedTimeoutMs : timeoutMs) - Date.now()
    try {
      return await DaemonClient.connect(endpoint, handlers, Math.max(remaining(), RETRY_MS))
    } catch (error) {
      if (!(error instanceof DaemonError) || error.code !== 'connection_failed') throw error
    }
    if (engine?.outcome === 'failed') throw startFailed()
    // It exits with 0 when another holds the lock. If that one is leaving,
    // nobody listens: try again.
    foundLocked ||= engine?.outcome === 'locked'
    if (remaining() <= 0) throw startFailed()
    if (!engine || engine.outcome === 'locked') engine = startEngine(binary, env)
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS))
  }
}

interface Engine {
  outcome?: 'locked' | 'failed'
}

/** Detached and with no stream of ours, so that it does not die with the app. */
function startEngine(binary: string, env: NodeJS.ProcessEnv): Engine {
  const engine: Engine = {}
  try {
    const direct = process.platform === 'win32' || !existsSync(BASH)
    // -p: run no startup file of the person.
    const [command, args] = direct ? [binary, ['serve']] : [BASH, ['-p', '-c', CLOSE_AND_EXEC, binary, 'serve']]
    const child = spawn(command, args, { env, detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', () => (engine.outcome = 'failed'))
    child.on('exit', (code) => (engine.outcome = code === 0 ? 'locked' : 'failed'))
    child.unref()
  } catch {
    engine.outcome = 'failed'
  }
  return engine
}
