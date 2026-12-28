// What the agents of the tests do with the services of Termo: they are stand-ins
// that call the real `termod service` from their sessions.

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import type { AddressInfo } from 'node:net'
import type { TermoApi } from '../src/shared/api'
import { binary } from '../src/main/test-support/engine'
import { expect, type Termo } from './fixtures'

declare const window: { termo: TermoApi }

export const turn = (termo: Termo, on: boolean) =>
  termo.page.evaluate((autoServices) => window.termo.setSettings({ codexOwnProcess: true, autoServices }), on)

export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

/** A session with an agent that is working, with the hooks of Termo. */
export async function startAgent(termo: Termo): Promise<number> {
  await termo.addProject()
  await turn(termo, true)
  await termo.activateClaude()
  return newAgent(termo)
}

/** Another one, once they are activated. */
export async function newAgent(termo: Termo, name = 'claude'): Promise<number> {
  await termo.newSession('Claude Code', name)
  const { id } = (await termo.state()).sessions.at(-1)!
  await termo.prompt(id)
  return id
}

/** The agent runs a command, which the person allows in its terminal. */
export async function agentRuns(termo: Termo, session: number, command: string, pane = 'claude'): Promise<void> {
  termo.cue(session, { do: 'run', command })
  await termo.expectStatus(session, 'needs')
  await expect.poll(() => termo.screen(termo.pane(pane))).toContain('allow ')
  await termo.page.keyboard.press('Enter')
}

/** Without waiting for what comes of it. */
export async function send(termo: Termo, session: number, name: string, asked: object, pane?: string): Promise<void> {
  writeFileSync(termo.file(`${name}.json`), JSON.stringify(asked))
  const command = `'${binary}' service apply <${name}.json >${name}.part 2>&1; mv ${name}.part ${name}.answer`
  await agentRuns(termo, session, command, pane)
}

/** What it asks for goes to `<name>.json`, and the answer that it gets to `<name>.answer`. */
export async function apply(termo: Termo, session: number, name: string, asked: object): Promise<void> {
  await send(termo, session, name, asked)
  // One that is refused at once says why.
  await expect.poll(async () => termo.read(`${name}.answer`) ?? (await termo.state()).requests?.length).toBe(1)
}

/** As JSON, once it is there. */
export async function answerOf(termo: Termo, name: string): Promise<Record<string, unknown>> {
  await expect.poll(() => existsSync(termo.file(`${name}.answer`)), { timeout: 20_000 }).toBe(true)
  const text = readFileSync(termo.file(`${name}.answer`), 'utf8')
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error(text)
  }
}
