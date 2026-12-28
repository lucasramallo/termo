// What the agents left running out of their terminals: it can be stopped, or
// become a service.

import { useEffect, useId, useRef, useState } from 'react'
import type { Detected } from '../../../shared/api'
import { kindNames } from '../labels'
import { useUsage } from '../state/monitor'
import { detectedLabel, folderInside } from '../state/requests'
import { useStore } from '../state/store'
import { Modal } from './Modal'
import { FIRST_LOOK_MS, ignoreHeld, useSeen } from './seen'
import { intoSight, ServiceFields, type TypedService } from './ServiceFields'
import { ClippedCommand, type Controls, Row, useControl } from './Services'
import { Verbatim } from './Verbatim'

/** What can be done with it. While it is being stopped, nothing. */
export function useDetectedControls({ id, stopping }: Detected): Controls & { status: 'running' | 'stopping' } {
  const { state, actions } = useStore()
  const control = useControl(id)
  const ends = stopping || state.ending.includes(id)
  return {
    status: ends ? 'stopping' : 'running',
    toggle: control('Parar', 'stop', ends, () => void actions.stopDetected(id)),
    restart: null
  }
}

/** Who left it there. */
export const whoLeft = ({ agent, sessionId }: Detected): string =>
  [agent && kindNames[agent], sessionId === null && 'sessão encerrada'].filter(Boolean).join(', ')

export const aboutDetected = (server: Detected): string => `${detectedLabel(server)}\nPasta: ${server.folder}`

export function AdoptButton({ server }: { server: Detected }) {
  const { actions } = useStore()
  return (
    <button
      className="service-port"
      aria-haspopup="dialog"
      aria-label={`Transformar ${server.name} em serviço`}
      onClick={() => actions.openAdoption(server.id)}
    >
      Transformar em serviço
    </button>
  )
}

export function DetectedGroup({ servers }: { servers: Detected[] }) {
  if (servers.length === 0) return null
  return (
    <section className="detected">
      <h3>Deixados rodando por agents</h3>
      <p>Ainda não são serviços do Termo, por isso não têm logs aqui.</p>
      {servers.map((server) => (
        <DetectedRow key={server.id} server={server} />
      ))}
    </section>
  )
}

function DetectedRow({ server }: { server: Detected }) {
  const { status, ...controls } = useDetectedControls(server)
  const who = whoLeft(server)
  return (
    <Row
      name={server.name}
      status={status}
      controls={controls}
      usage={useUsage(server.id)}
      ports={server.ports}
      current={false}
      title={aboutDetected(server)}
    >
      {who && <span>{who}</span>}
      <ClippedCommand text={detectedLabel(server)} title={aboutDetected(server)} />
      {status === 'running' && <AdoptButton server={server} />}
    </Row>
  )
}

/** Puts a service in the place of one of them. */
export function AdoptDialog({ server }: { server: Detected }) {
  const { state, actions } = useStore()
  const titleId = useId()
  const problemId = useId()
  const project = state.projects.find(({ id }) => id === server.projectId)
  const inside = project ? folderInside(project, server.folder) : null
  // The command was chosen by the agent: no press sends it before it could be read.
  const isSeen = useSeen(server, FIRST_LOOK_MS)
  const [typed, setTyped] = useState<TypedService>({
    name: server.name,
    command: server.command ?? '',
    folder: inside ?? '',
    port: String(server.ports[0] ?? '')
  })
  const [problem, setProblem] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  /** It ended, and there is no service: what was typed is all that is left. */
  const [over, setOver] = useState(false)
  const close = useRef<HTMLButtonElement>(null)
  // The other button is gone.
  useEffect(() => {
    if (over) close.current?.focus()
  }, [over])

  const save = async () => {
    if (saving || over || !isSeen) return
    setSaving(true)
    // What is wrong is told again, and seen, even if it is the same.
    setProblem(null)
    const answer = await actions.adoptDetected(server, { ...typed, name: typed.name.trim() || server.name })
    setProblem(answer.over ? `${answer.problem} Nenhum serviço foi criado.` : answer.problem)
    setOver(answer.over)
    setSaving(false)
  }
  return (
    <Modal className="service-dialog" labelledBy={titleId} onDismiss={actions.dismissDialog}>
      <form
        onKeyDown={(event) => {
          // The key that opened the dialog may still be held down.
          if (event.key === 'Enter' && event.repeat) event.preventDefault()
        }}
        onSubmit={(event) => {
          event.preventDefault()
          void save()
        }}
      >
        <h2 id={titleId}>Transformar em serviço</h2>
        {/* It takes the focus, so that no key sends what the person did not go to. */}
        <p className="service-note" tabIndex={-1} data-autofocus>
          {server.command === null
            ? 'O Termo para o programa e inicia o comando que você digitar no lugar dele, com logs.'
            : 'O Termo para o programa e inicia este comando no lugar dele, com logs. O comando vem do sistema e pode não ser o que foi digitado: confira antes.'}
        </p>
        {server.command === null && (
          <p className="service-note">
            O Termo não sabe com que comando ele foi iniciado. O programa se apresenta como{' '}
            <Verbatim text={server.title} />, o que pode não ser o comando.
          </p>
        )}
        {inside === null && (
          <p className="service-note">
            Ele roda em <Verbatim text={server.folder} />, fora dos projetos do Termo. O serviço fica em {project?.name}.
          </p>
        )}
        <ServiceFields
          {...typed}
          problemId={problem === null ? undefined : problemId}
          onChange={(change) => setTyped({ ...typed, ...change })}
        />
        {saving && (
          <p className="service-note" role="status">
            Parando o programa. Pode levar até 20 segundos.
          </p>
        )}
        {problem !== null && (
          <p ref={intoSight} id={problemId} className="error" role="alert">
            {problem}
          </p>
        )}
        <div className="dialog-buttons">
          {!over && (
            <button className="primary" type="submit" aria-disabled={saving || !isSeen || undefined} onKeyDown={ignoreHeld}>
              Parar e transformar
            </button>
          )}
          <button ref={close} className="quiet" type="button" onClick={actions.dismissDialog}>
            {over || saving ? 'Fechar' : 'Cancelar'}
          </button>
        </div>
      </form>
    </Modal>
  )
}
