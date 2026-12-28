// Puts an installed version to use, with one click: first the window, which
// opens again as the new one, and then the engine.

import { type Result, SESSIONS_RUNNING, type UpdateState } from '../shared/api'
import type { DaemonLink } from './daemon-link'
import type { Installation } from './installation'

/**
 * The argument that the old window starts the new one with. It may bring the
 * process id of the engine whose sessions the person agreed to end.
 */
const FLAG = '--update-engine'

export interface Intention {
  endSessionsOf: number | undefined
}

/** Undefined without the argument. */
export function intentionOf(argv: string[]): Intention | undefined {
  const arg = argv.findLast((arg) => arg === FLAG || arg.startsWith(`${FLAG}=`))
  if (arg === undefined) return undefined
  const pid = /^[1-9]\d{0,9}$/.exec(arg.slice(FLAG.length + 1))
  return { endSessionsOf: pid ? Number(pid[0]) : undefined }
}

/** For the new window: those of this one, with the intention or without it. */
export function argumentsWith(argv: string[], intention: Intention | undefined): string[] {
  const args = argv.filter((arg) => arg !== FLAG && !arg.startsWith(`${FLAG}=`))
  if (!intention) return args
  const { endSessionsOf } = intention
  return [...args, endSessionsOf === undefined ? FLAG : `${FLAG}=${endSessionsOf}`]
}

export interface UpdaterOptions {
  link: Pick<DaemonLink, 'engine' | 'state' | 'replace' | 'restart'>
  /** The engine of this version. */
  binary: string
  buildOf(binary: string): Promise<string | undefined>
  /** False to leave alone an engine that is not the one in `binary`. */
  followsEngine: boolean
  /** Undefined if this app is not one that is installed. */
  installation: Pick<Installation, 'check' | 'replaced'> | undefined
  /** Closes this window and opens the one that is installed now. */
  relaunch(intention: Intention | undefined): void
  onChange(state: UpdateState): void
}

const failed = (code: string, message: string): Result<never> => ({ ok: false, code, message })
const done: Result<void> = { ok: true, value: undefined }

export class Updater {
  state: UpdateState = { available: false, failure: null }

  /** Of the engine in `binary`, or undefined if there is none that works. */
  private build: string | undefined
  private failure: string | null = null
  private running: Promise<Result<void>> | undefined
  /** The new window is on its way. */
  private leaving = false
  private readonly options: UpdaterOptions

  constructor(options: UpdaterOptions) {
    this.options = options
  }

  /** Once, with the first connection. The intention is of the window before this one. */
  async start(connected: Promise<Result<void>>, intention: Intention | undefined): Promise<void> {
    const [build, { ok }] = await Promise.all([this.options.buildOf(this.options.binary), connected])
    this.build = build
    // Without asking, and only for the engine: this window is already the new one.
    if (intention && ok && this.engineIsOld()) {
      await this.once(() => this.updateEngine(intention.endSessionsOf))
    }
    this.refresh()
  }

  /** Looks for another installation. */
  async check(): Promise<void> {
    await this.options.installation?.check()
    this.refresh()
  }

  /** After a change of the engine too. */
  refresh(): void {
    // It is neither one engine nor the other.
    if (this.running) return
    const available = this.options.installation?.replaced === true || this.engineIsOld()
    if (!available) this.failure = null
    const { state, failure } = this
    if (state.available === available && state.failure === failure) return
    this.state = { available, failure }
    this.options.onChange(this.state)
  }

  /** What the click does. Another one meanwhile gets the same answer. */
  update(endSessions: boolean): Promise<Result<void>> {
    if (this.leaving) return Promise.resolve(done)
    return this.once(() => this.run(endSessions))
  }

  private once(run: () => Promise<Result<void>>): Promise<Result<void>> {
    this.running ??= run()
      .catch((error): Result<void> => failed('internal', error instanceof Error ? error.message : String(error)))
      .then((result) => {
        this.running = undefined
        this.failure = result.ok || result.code === SESSIONS_RUNNING ? null : result.message
        this.refresh()
        return result
      })
    return this.running
  }

  private engineIsOld(): boolean {
    const { engine } = this.options.link
    // Without a build it is from before there were any. An empty one is not known.
    if (!this.options.followsEngine || !engine || this.build === undefined || engine.build === '') return false
    return engine.build !== this.build
  }

  private async run(endSessions: boolean): Promise<Result<void>> {
    const { installation, link, binary, buildOf, relaunch } = this.options
    const replaced = (await installation?.check()) ?? false
    // Again, since the file may be another by now. An engine that does not even
    // tell its build must not cost the sessions of the one that works.
    const build = await buildOf(binary)
    if (build === undefined) return failed('update_failed', 'A versão instalada não funciona. Nada mudou.')
    this.build = build
    const endSessionsOf = endSessions ? link.engine?.pid : undefined
    if (!replaced) return this.engineIsOld() ? this.updateEngine(endSessionsOf) : done

    if (this.engineIsOld()) {
      const refused = await this.refuseToEnd(endSessionsOf)
      if (refused) return refused
    }
    this.leaving = true
    relaunch(this.engineIsOld() ? { endSessionsOf } : undefined)
    return done
  }

  private async updateEngine(endSessionsOf: number | undefined): Promise<Result<void>> {
    const { link, binary } = this.options
    if (link.engine?.canReplace) return link.replace(binary)
    return (await this.refuseToEnd(endSessionsOf)) ?? link.restart()
  }

  /** If the update would end sessions, and nobody agreed to it. */
  private async refuseToEnd(endSessionsOf: number | undefined): Promise<Result<never> | undefined> {
    const { link } = this.options
    if (link.engine?.canReplace || (endSessionsOf !== undefined && link.engine?.pid === endSessionsOf)) return undefined
    const state = await link.state()
    if (!state.ok) return state
    const running = state.value.sessions.some(({ status }) => status === 'running')
    return running ? failed(SESSIONS_RUNNING, 'Há sessões em andamento.') : undefined
  }
}
