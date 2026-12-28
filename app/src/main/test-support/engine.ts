// A real engine in temporary directories, for tests. It never sees the data of
// whoever runs them.

import { spawn } from 'node:child_process'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** For the tests that need Unix signals or shell scripts. */
export const unix = process.platform !== 'win32'

/** The variable is for a build that nobody is changing meanwhile. */
export const binary =
  process.env['TERMO_DAEMON_BIN'] ||
  join(import.meta.dirname, '../../../../target/debug', unix ? 'termod' : 'termod.exe')

/** A program that fails when started as the engine, on every system. */
export const failingBinary = process.execPath

/** What the engine and a shell in it need, with `home` as the home directory. */
function userEnv(home: string): Record<string, string> {
  if (unix) return { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: home, SHELL: '/bin/sh' }
  // Windows programs need much of the environment, including USERNAME for the pipe.
  const inherited = { ...process.env } as Record<string, string>
  return { ...inherited, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home }
}

export interface Sandbox {
  root: string
  env: Record<string, string>
  /** Stops the engines given to it and removes the directories. */
  dispose(): Promise<void>
  track(pid: number): void
}

export function sandbox(): Sandbox {
  if (!existsSync(binary)) throw new Error(`build the engine first (cargo build): ${binary}`)
  const root = mkdtempSync(join(tmpdir(), 'termo-test-'))
  const pids = new Set<number>()
  return {
    root,
    env: {
      ...userEnv(root),
      TERMO_RUNTIME_DIR: join(root, 'run'),
      TERMO_DATA_DIR: join(root, 'data'),
      // Ends an engine that a failed test left behind.
      TERMO_IDLE_MS: '10000'
    },
    track: (pid) => void pids.add(pid),
    async dispose() {
      for (const pid of pids) await stop(pid)
      // Windows frees the directory of a dead process a moment later.
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  }
}

export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export async function until(condition: () => boolean, what: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

export async function stop(pid: number): Promise<void> {
  if (!isAlive(pid)) return
  process.kill(pid, 'SIGTERM')
  await until(() => !isAlive(pid), `engine ${pid} to stop`)
}

/** Starts an engine and waits until it says it accepts connections. */
export async function startEngine(box: Sandbox): Promise<number> {
  const child = spawn(binary, ['serve'], { env: box.env, stdio: ['ignore', 'pipe', 'ignore'] })
  box.track(child.pid!)
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`the engine exited with ${code}`)))
    child.stdout.once('data', () => resolve())
  })
  return child.pid!
}

/** Another build of the engine, that works. */
export function otherBuild(path: string): string {
  copyFileSync(binary, path)
  // Programs ignore what comes after their end.
  appendFileSync(path, 'another build')
  chmodSync(path, 0o755)
  return path
}

/** A program that tells a build, like an engine, and does `body` when asked to try a state. */
export function brokenBuild(path: string, body = 'exit 1'): string {
  writeFileSync(path, `#!/bin/sh\nif [ "$1" = build ]; then echo abad1dea; exit; fi\n${body}\n`)
  chmodSync(path, 0o755)
  return path
}

const support = (file: string) => join(import.meta.dirname, file)

/** An engine from before it could be replaced, as `old-engine.ts` says. */
export async function startOldEngine(env: Record<string, string>): Promise<number> {
  const args = ['--import', pathToFileURL(support('ts-resolve.mjs')).href, support('old-engine.ts')]
  const child = spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'inherit'] })
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error(`the old engine exited with ${code}`)))
    child.stdout.once('data', () => resolve())
  })
  return child.pid!
}
