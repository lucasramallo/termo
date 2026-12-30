// The conversations to go back to.

import type { Conversation, Session } from '../../../shared/api'
import { plain } from './search'

const names = ['Hoje', 'Ontem', 'Últimos 7 dias', 'Últimos 30 dias', 'Mais antigas'] as const

/** By the days of the calendar, and only the groups that have something. */
export function groupByAge(conversations: Conversation[], now: number): { name: string; items: Conversation[] }[] {
  const startOf = (daysAgo: number) => {
    const day = new Date(now)
    day.setHours(0, 0, 0, 0)
    return day.setDate(day.getDate() - daysAgo)
  }
  const starts = [startOf(0), startOf(1), startOf(7), startOf(30), -Infinity]
  return names
    .map((name, index) => ({
      name,
      items: conversations.filter(({ at }) => starts.findIndex((start) => at >= start) === index)
    }))
    .filter(({ items }) => items.length > 0)
}

/** Those with all the words, in the title or in the name of the project. */
export function filterConversations(
  conversations: Conversation[],
  query: string,
  projectName: (id: string) => string
): Conversation[] {
  const words = plain(query).split(/\s+/).filter(Boolean)
  return conversations.filter(({ title, projectId }) => {
    const text = plain(`${title} ${projectName(projectId)}`)
    return words.every((word) => text.includes(word))
  })
}

/** The session where the conversation is open now. */
export const sessionWith = (sessions: Session[], conversation: string): Session | undefined =>
  sessions.find((session) => session.status === 'running' && session.conversation === conversation)
