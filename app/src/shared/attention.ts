// How the person is told of what an agent did, on the desktop and in the window.

import type { AgentName, AgentStatus } from './protocol'

const names: Record<AgentName, string> = { claude: 'Claude Code', codex: 'Codex' }

const happenings: Partial<Record<AgentStatus, string>> = {
  needs: 'precisa de você',
  done: 'terminou',
  failed: 'falhou'
}

/** Undefined for a status that calls nobody. */
export function attentionText(agent: AgentName, status: AgentStatus): string | undefined {
  const happened = happenings[status]
  return happened && `${names[agent]} ${happened}`
}
