// Which notices show that the plugin of an agent works as it is now: an agent
// goes on with the hooks that it started with after they are removed.

import type { PluginName, PluginStates, Result } from '../shared/api'
import type { DaemonEvent, EngineSnapshot, Session } from '../shared/protocol'
import { type Agent, type AgentPlugins, reportingAgent } from './agent-plugins'

export interface AgentActivationOptions {
  plugins: Omit<AgentPlugins, 'codexLimits'>
  /** Once for each agent, after its state was asked for or its plugin changed. */
  onActive(agent: Agent): void
  /** After each change of a plugin, whether it worked or not. */
  onChange(name: PluginName, change: 'install' | 'remove', worked: boolean): void
}

export class AgentActivation {
  /** The agent that runs in each session, if it told anything. */
  private readonly running = new Map<number, Agent>()
  /** Sessions whose agent started before the last change of its plugin. */
  private readonly old = new Set<number>()
  private readonly told = new Set<Agent>()
  private readonly options: AgentActivationOptions

  constructor(options: AgentActivationOptions) {
    this.options = options
  }

  states(): Promise<PluginStates> {
    this.told.clear()
    return this.options.plugins.states()
  }

  async install(name: PluginName): Promise<Result<void>> {
    return this.changed(name, 'install', await this.options.plugins.install(name))
  }

  async remove(name: PluginName): Promise<Result<void>> {
    return this.changed(name, 'remove', await this.options.plugins.remove(name))
  }

  private changed(name: PluginName, change: 'install' | 'remove', result: Result<void>): Result<void> {
    this.options.onChange(name, change, result.ok)
    // The one of the services has no hooks.
    if (!result.ok || name === 'codex-services') return result
    for (const [id, agent] of this.running) if (agent === name) this.old.add(id)
    this.told.delete(name)
    return result
  }

  /** What was running before the window. Takes only what is not known: an event may have been faster. */
  learn({ sessions }: EngineSnapshot): void {
    for (const session of sessions) if (!this.running.has(session.id)) this.follow(session)
  }

  receive(event: DaemonEvent): void {
    if (event.event === 'session.closed') this.leave(event.data.id)
    if (event.event !== 'session.updated') return
    this.follow(event.data)
    const agent = reportingAgent(event)
    if (!agent || this.old.has(event.data.id)) return
    this.options.plugins.markActive(agent)
    if (this.told.has(agent)) return
    this.told.add(agent)
    this.options.onActive(agent)
  }

  /** When the engine is gone: the next one uses the same ids. */
  forget(): void {
    this.running.clear()
    this.old.clear()
  }

  private follow({ id, status, agent }: Session): void {
    // Another agent in the same terminal has the hooks of now.
    if (!agent || status !== 'running' || this.running.get(id) !== agent.name) this.leave(id)
    if (agent && status === 'running') this.running.set(id, agent.name)
  }

  private leave(id: number): void {
    this.running.delete(id)
    this.old.delete(id)
  }
}
