// What a person chooses for an environment, before it is saved.

import type { Container, Environment, EnvironmentItem, ItemTarget, Project, Service } from '../../../shared/api'
import { folderHint } from '../labels'
import { sameContainer } from './environments'

export const MAX_ENVIRONMENT_NAME = 40
export const MAX_ITEMS = 50
/** The engine takes a few more. */
const MAX_KEY = 60

/** Something that can be in an environment. */
export interface Choice {
  /** The same for the same target. */
  id: string
  name: string
  /** What it is listed under. */
  group: string
  target: ItemTarget
  /** Where it comes from, in full. */
  about: string
}

/** What was chosen, each with what it depends on. By the id of the choices. */
export type Draft = ReadonlyMap<string, readonly string[]>

function idOf(target: ItemTarget): string {
  return target.type === 'service'
    ? `service ${target.serviceId}`
    : `container ${JSON.stringify([target.folder, target.files, target.service])}`
}

/** The services by project, and the containers by the Compose project. What the environment already has is always there. */
export function choicesOf(
  projects: Project[],
  services: Service[],
  containers: Container[],
  environment: Environment | undefined
): Choice[] {
  const choices = new Map<string, Choice>()
  const add = (target: ItemTarget, more: Omit<Choice, 'id' | 'target'>) => {
    const id = idOf(target)
    // Of a service with many containers there is one.
    if (!choices.has(id)) choices.set(id, { id, target, ...more })
  }
  for (const project of projects) {
    const hint = folderHint(project, projects)
    const group = hint === undefined ? project.name : `${project.name} (${hint})`
    for (const { id, projectId, name, command } of services) {
      if (projectId === project.id) add({ type: 'service', serviceId: id }, { name, group, about: command })
    }
  }
  const found = [...containers].sort((a, b) => a.composeProject.localeCompare(b.composeProject))
  for (const { composeProject, folder, files, service } of found) {
    const about = (files.length > 0 ? files : [folder]).join('\n')
    // As the environment has it, which may be without the files.
    const own = environment?.items.find((item) => item.type === 'container' && sameContainer(item, { folder, files, service }))
    add(own ? targetOf(own) : { type: 'container', folder, files, service }, { name: service, group: `Contêineres de ${composeProject}`, about })
  }
  for (const item of environment?.items ?? []) {
    if (item.type !== 'container') continue
    const { type, folder, files, service } = item
    const place = `Contêineres de ${folder.split('/').findLast(Boolean) ?? folder}`
    // Beside the one that exists, it would look the same.
    const hasOther = containers.some((other) => other.folder === folder && other.service === service)
    const group = hasOther ? `${place}, com outros arquivos do Compose` : place
    add({ type, folder, files, service }, { name: service, group, about: [folder, ...files].join('\n') })
  }
  return [...choices.values()]
}

const targetOf = (item: EnvironmentItem): ItemTarget =>
  item.type === 'service'
    ? { type: 'service', serviceId: item.serviceId }
    : { type: 'container', folder: item.folder, files: item.files, service: item.service }

export function draftOf(environment: Environment | undefined): Draft {
  const items = environment?.items ?? []
  const ids = new Map(items.map((item) => [item.key, idOf(targetOf(item))]))
  return new Map(items.map((item) => [ids.get(item.key)!, item.needs.flatMap((need) => ids.get(need) ?? [])]))
}

/** What leaves is no longer needed by anything, so that it can come back without a cycle. */
export function mark(draft: Draft, id: string, marked: boolean): Draft {
  if (marked) return new Map([...draft, [id, draft.get(id) ?? []]])
  const others = [...draft].filter(([other]) => other !== id)
  return new Map(others.map(([other, needs]) => [other, needs.filter((need) => need !== id)]))
}

export function setNeed(draft: Draft, id: string, need: string, needed: boolean): Draft {
  const others = (draft.get(id) ?? []).filter((other) => other !== need)
  return new Map([...draft, [id, needed ? [...others, need] : others]])
}

/** Those that already depend on it, even through others, and itself: it cannot depend on them. */
export function dependentsOf(draft: Draft, id: string): Set<string> {
  const found = new Set([id])
  for (const each of found) {
    for (const [other, needs] of draft) if (needs.includes(each)) found.add(other)
  }
  return found
}

/** In the order of the choices. The keys that the environment had stay: the engine knows its items by them. */
export function itemsOf(draft: Draft, choices: Choice[], environment: Environment | undefined): EnvironmentItem[] {
  const old = new Map((environment?.items ?? []).map((item) => [idOf(targetOf(item)), item.key]))
  const chosen = choices.filter(({ id }) => draft.has(id))
  const keys = new Map<string, string>()
  const used = new Set(chosen.flatMap(({ id }) => old.get(id) ?? []))
  for (const { id, name } of chosen) {
    const base = [...name].slice(0, MAX_KEY).join('')
    let key = old.get(id) ?? base
    for (let count = 2; !old.has(id) && used.has(key); count += 1) key = `${base} ${count}`
    used.add(key)
    keys.set(id, key)
  }
  return chosen.map(({ id, target }) => ({
    key: keys.get(id)!,
    needs: draft.get(id)!.flatMap((need) => keys.get(need) ?? []),
    ...target
  }))
}

/** Why it cannot be saved. The engine has the same rules, but for an empty one. */
export function environmentProblem(name: string, count: number): string | null {
  const length = [...name.trim()].length
  if (length < 1 || length > MAX_ENVIRONMENT_NAME) return `O nome precisa ter de 1 a ${MAX_ENVIRONMENT_NAME} caracteres.`
  if (count === 0) return 'Marque pelo menos um serviço ou contêiner.'
  if (count > MAX_ITEMS) return `Um ambiente pode ter até ${MAX_ITEMS} itens.`
  return null
}
