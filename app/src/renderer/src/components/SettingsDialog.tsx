import { type ReactNode, useId, useState } from 'react'
import type { AgentName, PluginState } from '../../../shared/api'
import { kindNames } from '../labels'
import { useStore } from '../state/store'
import { agentNames, approval, BusyButton, folders } from './AgentSetup'
import { ConfirmDialog } from './ConfirmDialog'
import { Icon } from './Icon'
import { Modal } from './Modal'

export function SettingsDialog() {
  const { state, actions } = useStore()
  const { states, checking, failure } = state.plugins
  const [removing, setRemoving] = useState<AgentName | null>(null)
  const id = useId()

  return (
    <>
      <Modal className="settings" labelledBy={id} onDismiss={actions.dismissDialog}>
        <header>
          <h2 id={id}>Configurações</h2>
          <button
            className="icon-button"
            aria-label="Fechar"
            title="Fechar"
            data-autofocus
            onClick={actions.dismissDialog}
          >
            <Icon name="close" size={14} />
          </button>
        </header>

        {!state.canSaveSettings && (
          <p className="settings-note engine-note">
            O motor em uso é de antes da atualização do Termo. Para ativar os avisos e mudar as opções do Codex, encerre
            as sessões, feche o Termo, espere um minuto e abra de novo.
          </p>
        )}
        <section aria-labelledby={`${id}-plugins`}>
          <div className="settings-title">
            <h3 id={`${id}-plugins`}>Avisos dos agents</h3>
            <BusyButton className="quiet" busy={checking} onClick={actions.checkPlugins}>
              {checking ? 'Verificando…' : 'Verificar de novo'}
            </BusyButton>
          </div>
          <p className="settings-note">Mostram no Termo quando um agent precisa de você, termina ou falha.</p>
          {failure !== null && (
            <p className="error" role="alert">
              {failure}
            </p>
          )}
          <ul>
            {agentNames.map((agent) => (
              <PluginRow key={agent} agent={agent} state={states?.[agent]} onRemove={() => setRemoving(agent)} />
            ))}
          </ul>
        </section>

        {state.canSaveSettings && (
          <section aria-labelledby={`${id}-codex`}>
            <h3 id={`${id}-codex`}>Codex</h3>
            <OwnProcess />
          </section>
        )}
      </Modal>
      {removing && (
        <ConfirmDialog
          message={`Remover os avisos do ${kindNames[removing]}? O Termo tira o plugin dele da pasta ${folders[removing]} e deixa de mostrar o status nas sessões novas. Seus outros plugins e hooks continuam.`}
          confirm="Remover"
          onConfirm={() => {
            setRemoving(null)
            void actions.removePlugin(removing)
          }}
          onCancel={() => setRemoving(null)}
        />
      )}
    </>
  )
}

interface RowProps {
  agent: AgentName
  /** Undefined until it is known. */
  state: PluginState | undefined
  onRemove: () => void
}

function PluginRow({ agent, state, onRemove }: RowProps) {
  const { state: app, actions } = useStore()
  const running = app.plugins.running[agent]
  const error = app.plugins.errors[agent]
  const mute = agent === 'codex' && !app.settings.codexOwnProcess
  const installed = state !== undefined && ['installed', 'needs-approval', 'active'].includes(state)
  const old = !app.canSaveSettings
  const installable = !old && (state === 'outdated' || (state === 'available' && !mute))
  const install = () => void actions.installPlugin(agent)
  const name = kindNames[agent]
  const action = installed ? 'Remover' : state === 'outdated' ? 'Atualizar' : 'Ativar'
  const label = running === 'install' ? 'Instalando…' : running === 'remove' ? 'Removendo…' : action
  return (
    <li>
      <div className="plugin-text">
        <p className="plugin-name">
          <Icon name={agent} size={14} />
          {name}
        </p>
        <p className="settings-note">{old ? describeOld(state, app.plugins.checking) : describe(agent, state, mute, app.plugins.checking)}</p>
        {error && (
          <p className="error" role="alert">
            {error.message}
          </p>
        )}
      </div>
      {state === 'outdated' && !running && (
        <button className="quiet" aria-label={`Remover: ${name}`} onClick={onRemove}>
          Remover
        </button>
      )}
      {/* The same button for all it does, which keeps the focus in it. */}
      {(installed || installable || running) && (
        <BusyButton
          className="secondary"
          name={`${label}: ${name}`}
          busy={running !== undefined}
          onClick={installed ? onRemove : install}
        >
          {label}
        </BusyButton>
      )}
    </li>
  )
}

function describe(agent: AgentName, state: PluginState | undefined, mute: boolean, checking: boolean): ReactNode {
  const folder = <code>{folders[agent]}</code>
  switch (state) {
    case undefined:
      return checking ? 'Verificando…' : 'Não verificado.'
    case 'absent':
      return 'Não encontrado, ou sem suporte neste sistema.'
    case 'available':
      return mute ? 'Desativados. Precisam do processo próprio.' : <>Desativados. Ativar altera a pasta {folder}.</>
    case 'outdated':
      return (
        <>
          Há uma versão nova. Atualizar altera a pasta {folder}
          {agent === 'codex' ? ' e pede nova aprovação no Codex.' : '.'}
        </>
      )
  }
  if (mute) return 'Instalados, mas sem efeito enquanto o processo próprio estiver desligado.'
  if (state === 'active') return 'Ativos.'
  if (agent === 'claude') return 'Instalados. Abra uma sessão nova do Claude Code para começar.'
  return <>Falta aprovar, uma única vez. {approval}</>
}

/** With an engine from before the update, whatever is installed waits for the next one. */
function describeOld(state: PluginState | undefined, checking: boolean): ReactNode {
  if (state === undefined || state === 'absent') return describe('claude', state, false, checking)
  return state === 'available' ? 'Desativados.' : 'Instalados, mas sem efeito com o motor em uso.'
}

function OwnProcess() {
  const { state, actions } = useStore()
  const id = useId()
  return (
    <>
      <label className="switch">
        <span>Usar um processo próprio para o Codex</span>
        <input
          type="checkbox"
          role="switch"
          aria-describedby={id}
          checked={state.settings.codexOwnProcess}
          onChange={(event) => void actions.setCodexOwnProcess(event.target.checked)}
        />
      </label>
      <p className="settings-note" id={id}>
        Desligado, o Codex usa o servidor compartilhado com os outros terminais e fica sem status no Termo. Vale para
        sessões novas.
      </p>
      {state.settingsFailure !== null && (
        <p className="error" role="alert">
          {state.settingsFailure}
        </p>
      )}
    </>
  )
}
