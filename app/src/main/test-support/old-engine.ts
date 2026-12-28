// Stands for an engine from before it could be replaced: it has one session
// running, tells neither its build nor whether it can be replaced, and ends when
// it is told to. With OLD_ENGINE_STAYS, it does not.
import { mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname } from 'node:path'
import { endpointPath } from '../daemon-process'
import { encodeFrame, FrameDecoder } from '../frames'

const project = { id: 'antigo', name: 'antigo', path: '/', color: '#4f9dff', area: null }
const session = {
  id: 1,
  projectId: project.id,
  kind: 'shell',
  title: 'sessão antiga',
  cwd: '/',
  status: 'running',
  exitCode: null,
  cols: 80,
  rows: 24,
  createdAt: 1,
  agent: null,
  unread: false
}
const answers: Record<string, unknown> = {
  hello: { protocol: 1, version: '0.1.0', pid: process.pid },
  state: { projects: [project], sessions: [session], settings: { codexOwnProcess: true } },
  'session.attach': { replayStart: 0, replayEnd: 0, prelude: '' },
  'session.resize': {},
  'session.detach': {},
  'session.seen': {},
  'session.ack': {}
}

const endpoint = endpointPath(process.env)
mkdirSync(dirname(endpoint), { recursive: true, mode: 0o700 })
const server = createServer((socket) => {
  const decoder = new FrameDecoder()
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    for (const frame of decoder.push(chunk)) {
      if (frame.type !== 'json') continue
      const { id, method } = frame.value as { id: number; method: string }
      const result = answers[method]
      const error = { code: 'unknown_method', message: 'Método desconhecido.' }
      socket.write(encodeFrame({ type: 'json', value: result ? { id, result } : { id, error } }))
    }
  })
})
process.on('SIGTERM', () => {
  if (process.env['OLD_ENGINE_STAYS']) return
  rmSync(endpoint, { force: true })
  process.exit()
})
server.listen(endpoint, () => console.log('ready'))
