import type { ReactNode } from 'react'
import type { AgentName, PluginState } from '../../../shared/api'
import { kindNames } from '../labels'
import { useStore } from '../state/store'
import { Icon } from './Icon'

export const agentNames: AgentName[] = ['claude', 'codex']

/** What the commands of each agent change. */
export const folders: Record<AgentName, string> = { claude: '~/.claude', codex: '~/.codex' }

export const approval = (
  <>
    Abra o Codex, digite <code>/hooks</code> e aprove os avisos do Termo.
  </>
)

interface BusyButtonProps {
  className: string
  /** If its text is not enough for a screen reader. */
  name?: string
  busy: boolean
  onClick: () => void
  children: ReactNode
}

/** While busy it keeps its place and the focus. */
export function BusyButton({ className, name, busy, onClick, children }: BusyButtonProps) {
  return (
    <button
      className={className}
      type="button"
      aria-label={name}
      aria-disabled={busy || undefined}
      onClick={() => !busy && onClick()}
    >
      {children}
    </button>
  )
}

/** One card for each agent that does not tell its status yet. */
export function AgentSetup() {
  const { state, actions } = useStore()
  const { states, checking, failure, running, errors } = state.plugins

  // With it running, no plugin brings a status.
  if (!state.canSaveSettings) {
    return (
      <p className="setup-note">
        O motor em uso é de antes da atualização do Termo. Para ver o status dos agents, encerre as sessões, feche o
        Termo, espere um minuto e abra de novo.
      </p>
    )
  }
  if (!states) {
    if (checking) {
      return (
        <p className="setup-note" role="status">
          Verificando os avisos dos agents…
        </p>
      )
    }
    return (
      failure !== null && (
        <div className="setup-note" role="alert">
          {failure}
          <button className="quiet" onClick={actions.checkPlugins}>
            Verificar de novo
          </button>
        </div>
      )
    )
  }

  const shown = agentNames.filter((agent) => {
    // Without a process of its own it tells no status, whatever is done here.
    if (agent === 'codex' && !state.settings.codexOwnProcess) return false
    const failed = errors[agent]?.action === 'install'
    return failed || running[agent] !== undefined || !['absent', 'active'].includes(states[agent])
  })
  if (shown.length === 0) return null
  return (
    <section className="setup" aria-label="Avisos dos agents">
      <h2>Avisos dos agents</h2>
      <div className="setup-cards">
        {shown.map((agent) => (
          <SetupCard key={agent} agent={agent} state={states[agent]} />
        ))}
      </div>
    </section>
  )
}

function SetupCard({ agent, state }: { agent: AgentName; state: PluginState }) {
  const { state: app, actions } = useStore()
  const { running, errors, checking } = app.plugins
  const name = kindNames[agent]
  const error = errors[agent]
  const busy = running[agent] !== undefined
  const installable = state === 'available' || state === 'outdated' || state === 'absent'
  const [install, installing] = state === 'outdated' ? ['Atualizar', 'Atualizando…'] : ['Ativar', 'Ativando…']
  const label = running[agent] === 'remove' ? 'Removendo…' : busy ? installing : error ? 'Tentar de novo' : install
  return (
    <article className="setup-card" aria-label={`Avisos do ${name}`}>
      <h3>
        <Icon name={agent} size={14} />
        {name}
      </h3>
      <p>{explain(agent, state)}</p>
      {error && (
        <p className="error" role="alert">
          {error.message}
        </p>
      )}
      {(installable || busy) && (
        <BusyButton className="primary" busy={busy} onClick={() => void actions.installPlugin(agent)}>
          {label}
        </BusyButton>
      )}
      {!installable && !busy && agent === 'codex' && (
        <BusyButton className="secondary" busy={checking} onClick={actions.checkPlugins}>
          {checking ? 'Verificando…' : 'Verificar de novo'}
        </BusyButton>
      )}
    </article>
  )
}

function explain(agent: AgentName, state: PluginState): ReactNode {
  const name = kindNames[agent]
  const folder = <code>{folders[agent]}</code>
  switch (state) {
    case 'installed':
      if (agent === 'claude') return 'Avisos instalados. Abra uma sessão nova do Claude Code para começar.'
      return <>Falta aprovar, uma única vez. {approval} Se já aprovou, o status começa no próximo pedido.</>
    case 'needs-approval':
      return <>Falta aprovar, uma única vez. {approval}</>
    case 'outdated':
      return (
        <>
          Há uma versão nova dos avisos. Atualizar altera a pasta {folder}.
          {agent === 'codex' && ' Depois, será preciso aprovar de novo no Codex.'}
        </>
      )
    default:
      return (
        <>
          Ative para ver aqui quando o {name} precisa de você. O Termo instala um plugin no {name}, o que altera a
          pasta {folder}.{agent === 'codex' && ' Depois, você aprova os avisos uma vez no Codex.'}
        </>
      )
  }
}
