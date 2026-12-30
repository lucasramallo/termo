// The conversations that Claude Code keeps, to go back to one. They are read only
// when somebody asks, and only the ends of each file: a long one has many megabytes.

import { type FileHandle, open, readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Conversation, Project } from '../shared/api'

const END_BYTES = 64 * 1024
const MAX_PER_PROJECT = 100
const MAX_TITLE = 200
/** Claude Code cuts the names of folders here, and adds something to them. */
const MAX_FOLDER = 200
const FILE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/

type Entry = Record<string, unknown>
/** What a file tells. Null if it is not something to go back to. */
type Summary = { folder: string; title: string } | null

export class Conversations {
  private readonly root: string
  /** By path, while the file does not change. */
  private read = new Map<string, { version: string; summary: Summary }>()

  constructor(env: NodeJS.ProcessEnv) {
    this.root = join(env['CLAUDE_CONFIG_DIR'] || join(env['HOME'] || homedir(), '.claude'), 'projects')
  }

  /** Those of the projects, from the newest to the oldest. */
  async list(projects: Pick<Project, 'id' | 'path'>[]): Promise<Conversation[]> {
    const folders = await readdir(this.root).catch(() => [])
    const before = this.read
    this.read = new Map()
    const found: Conversation[] = []
    // One at a time, not to open hundreds of files at once.
    for (const project of projects) found.push(...(await this.ofProject(project, folders, before)))
    return found.sort((a, b) => b.at - a.at)
  }

  private async ofProject(
    { id: projectId, path }: Pick<Project, 'id' | 'path'>,
    folders: string[],
    before: Conversations['read']
  ): Promise<Conversation[]> {
    const name = path.replaceAll(/[^a-zA-Z0-9]/g, '-')
    const own = folders.filter((folder) =>
      name.length > MAX_FOLDER ? folder.startsWith(name.slice(0, MAX_FOLDER)) : folder === name
    )
    const files = await Promise.all(
      own.map(async (folder) => {
        const names = await readdir(join(this.root, folder)).catch(() => [])
        return Promise.all(
          names.map(async (name) => {
            const id = FILE.exec(name)?.[1]
            if (id === undefined) return []
            const file = join(this.root, folder, name)
            const info = await stat(file).catch(() => undefined)
            return info?.isFile() ? [{ id, file, at: info.mtimeMs, size: info.size }] : []
          })
        )
      })
    )
    const newest = files.flat(2).sort((a, b) => b.at - a.at).slice(0, MAX_PER_PROJECT)
    const conversations = await Promise.all(
      newest.map(async ({ id, file, at, size }): Promise<Conversation[]> => {
        const version = `${at} ${size}`
        const known = before.get(file)
        const summary = known?.version === version ? known.summary : await summaryOf(file, size).catch(() => null)
        this.read.set(file, { version, summary })
        // Other folders may have the same name there.
        return summary?.folder === path ? [{ id, projectId, title: summary.title, at }] : []
      })
    )
    return conversations.flat()
  }
}

async function summaryOf(path: string, size: number): Promise<Summary> {
  const file = await open(path)
  try {
    const start = entriesOf(await readAt(file, 0, Math.min(size, END_BYTES)))
    const end = size > END_BYTES ? entriesOf(await readAt(file, size - END_BYTES, END_BYTES)) : start
    const folder = start.map(({ cwd }) => cwd).find(isText)
    // From a program, and not from a person in a terminal.
    const program = start.some(({ entrypoint }) => isText(entrypoint) && entrypoint.startsWith('sdk'))
    if (folder === undefined || program) return null
    const last = (key: string) => end.findLast((entry) => isText(entry[key]))?.[key] ?? start.findLast((entry) => isText(entry[key]))?.[key]
    const title = [last('customTitle'), last('aiTitle'), firstPrompt(start), last('lastPrompt')].find(isText)
    if (title === undefined) return null
    return { folder, title: [...title.trim().replaceAll(/\s+/g, ' ')].slice(0, MAX_TITLE).join('') }
  } finally {
    await file.close()
  }
}

async function readAt(file: FileHandle, position: number, length: number): Promise<string> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(length), 0, length, position)
  return buffer.toString('utf8', 0, bytesRead)
}

/** Without the lines that were cut, or that make no sense. */
function entriesOf(text: string): Entry[] {
  return text.split('\n').flatMap((line) => {
    try {
      const entry: unknown = JSON.parse(line)
      return typeof entry === 'object' && entry !== null ? [entry as Entry] : []
    } catch {
      return []
    }
  })
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.trim() !== ''

function firstPrompt(entries: Entry[]): string | undefined {
  for (const { type, isMeta, message } of entries) {
    if (type !== 'user' || isMeta === true) continue
    const content = (message as { content?: unknown } | undefined)?.content
    const parts: unknown[] = Array.isArray(content) ? content.map((part) => (part as Entry | null)?.['text']) : [content]
    // What starts with a tag was written by Claude Code, like the commands.
    const text = parts.find((part) => isText(part) && !part.trimStart().startsWith('<'))
    if (isText(text)) return text
  }
  return undefined
}
