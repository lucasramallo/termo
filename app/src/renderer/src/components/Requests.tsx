// What the agents ask to register and start. The person sees all of it before
// allowing it, and nothing here opens or takes the focus by itself.

import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import type { RequestedItem, ServiceRequest, Session } from '../../../shared/api'
import { changeNames, kindNames, requestLabel, requestSizeLabel } from '../labels'
import type { ItemView } from '../state/environments'
import { folderOf, othersIn, requestOf } from '../state/requests'
import { useStore } from '../state/store'
import { Icon } from './Icon'
import { Modal } from './Modal'
import { intoSight } from './ServiceFields'
import { StatusGlyph } from './StatusGlyph'
import { Verbatim } from './Verbatim'

/** Until a press can be an answer: one that was on its way was for something else. */
const FIRST_LOOK_MS = 700
/** After what is on screen changed, which has to be read again. */
const SECOND_LOOK_MS = 1500

/** Opens the request of a session. */
export function RequestButton({ request, session, primary = false }: { request: ServiceRequest; session: Session; primary?: boolean }) {
  const { actions } = useStore()
  return (
    <button
      className={primary ? 'primary' : 'secondary'}
      aria-haspopup="dialog"
      aria-label={`Ver pedido de ${session.title}`}
      onClick={() => actions.openRequest(request.id)}
    >
      Ver pedido
    </button>
  )
}

/** Over the terminal of the session that asks, whose size it takes a line of. */
export function RequestStrip({ session }: { session: Session }) {
  const { state } = useStore()
  const request = requestOf(state.requests, session.id)
  if (!request) return null
  return (
    <div className="request-strip">
      <StatusGlyph status="needs" size={14} decorative />
      <p>{requestLabel(request, session)}</p>
      <RequestButton request={request} session={session} />
    </div>
  )
}

export function RequestDialog({ request, changed }: { request: ServiceRequest; changed: boolean }) {
  const { state, actions } = useStore()
  const { requests, sessions, projects, answering } = state
  const titleId = useId()
  const [failure, setFailure] = useState<{ request: ServiceRequest; message: string } | null>(null)
  const isReady = useSeen(request, changed ? SECOND_LOOK_MS : FIRST_LOOK_MS)
  const { list, hasMore, look } = useRest(request)

  const { id, sessionId, agent, environment, environmentChange, items, newProjects } = request
  const session = sessions.find((session) => session.id === sessionId)
  const project = projects.find((project) => project.id === session?.projectId)
  const from = [agent ? kindNames[agent] : 'Pedido de um programa no terminal', session?.title, project?.name]
  const same = items.filter(({ change }) => change === 'same')
  const news = items.filter(({ change }) => change !== 'same')
  const others = othersIn(state, request)
  const at = requests.findIndex((other) => other.id === id)
  const next = requests[(at + 1) % requests.length]
  const waits = !isReady || answering !== null

  const answer = async (accept: boolean) => {
    if (waits) return
    setFailure(null)
    const message = await actions.answerRequest(request, accept)
    if (message !== null) setFailure({ request, message })
  }
  const press = (accept: boolean) => ({
    'aria-disabled': waits || undefined,
    onKeyDown: ignoreHeld,
    onClick: () => void answer(accept)
  })

  return (
    <Modal className="request" labelledBy={titleId} onDismiss={actions.dismissDialog}>
      <header>
        <h2 id={titleId}>Autorizar serviços</h2>
        {at >= 0 && requests.length > 1 && (
          <p className="request-queue">
            Pedido {at + 1} de {requests.length}
            <button className="quiet" onClick={() => actions.openRequest(next!.id)}>
              Ver o próximo
            </button>
          </p>
        )}
        <p className="request-from">
          <Icon name={agent ?? 'shell'} size={14} />
          <span>{from.filter(Boolean).join(' · ')}</span>
        </p>
        <p>
          Pede para iniciar {requestSizeLabel(items)}
          {environment !== null && (
            <>
              {' '}
              no ambiente <Verbatim text={environment} className="plain" />
              {environmentChange === 'new' && ', que é novo'}
              {environmentChange === 'changed' && ', que muda'}
            </>
          )}
          .
        </p>
        {changed && (
          <p className="request-changed" role="status">
            O pedido mudou depois que você abriu. Confira de novo antes de autorizar.
          </p>
        )}
      </header>
      {/* It takes the focus, so that no key presses a button that the person did not go to. */}
      <div
        ref={list}
        className="request-items"
        tabIndex={-1}
        data-autofocus
        role="group"
        aria-label="O que vai rodar"
        onScroll={look}
      >
        {newProjects.length > 0 && <NewProjects folders={newProjects} />}
        {news.map((item, index) => (
          <Item key={index} item={item} />
        ))}
        {same.length > 0 && <h3>Já cadastrados, sem mudança</h3>}
        {same.map((item, index) => (
          <Item key={index} item={item} />
        ))}
        {others.length > 0 && <h3>Também iniciam, por já estarem no ambiente</h3>}
        {others.map((view) => (
          <Other key={view.key} view={view} />
        ))}
      </div>
      <footer>
        {hasMore && <p className="request-more">Há mais abaixo. Role para ver tudo.</p>}
        <p>
          Autorizar vale para estes comandos, e não para o conteúdo dos arquivos: um comando como <code>make dev</code> e um
          arquivo do Compose rodam o que o arquivo disser na hora de iniciar.
        </p>
        {failure !== null && (
          <p ref={intoSight} className="error" role="alert">
            {failure.message}
          </p>
        )}
        <div className="dialog-buttons">
          <button className="primary" {...press(true)}>
            Autorizar e iniciar
          </button>
          <button className="secondary" {...press(false)}>
            Recusar
          </button>
          <button className="quiet" title="O pedido continua esperando" onClick={actions.dismissDialog}>
            Decidir depois
          </button>
        </div>
      </footer>
    </Modal>
  )
}

/** A key held down since before would press over and over. */
function ignoreHeld(event: KeyboardEvent): void {
  if (event.repeat) event.preventDefault()
}

/** This very content has been in front of the person for a while, with the window active. */
function useSeen(request: ServiceRequest, ms: number): boolean {
  const { windowActive } = useStore().state
  const [seen, setSeen] = useState<ServiceRequest | null>(null)
  useEffect(() => {
    if (!windowActive) return
    const timer = setTimeout(() => setSeen(request), ms)
    return () => {
      clearTimeout(timer)
      setSeen(null)
    }
  }, [request, ms, windowActive])
  return seen === request
}

/** Whether there is something below what the list shows. */
function useRest(request: ServiceRequest) {
  const list = useRef<HTMLDivElement>(null)
  const [hasMore, setHasMore] = useState(false)
  const look = () => {
    const { scrollHeight, scrollTop, clientHeight } = list.current!
    setHasMore(scrollHeight - scrollTop - clientHeight > 8)
  }
  useEffect(() => {
    // Another one starts from its top.
    list.current!.scrollTop = 0
  }, [request.id])
  // What is around it takes room from it too, so at each render.
  useEffect(look)
  useEffect(() => {
    window.addEventListener('resize', look)
    return () => window.removeEventListener('resize', look)
  }, [])
  return { list, hasMore, look }
}

function NewProjects({ folders }: { folders: string[] }) {
  const id = useId()
  return (
    <section className="request-projects">
      <h3 id={id}>Pastas que viram projetos no Termo</h3>
      <ul aria-labelledby={id}>
        {folders.map((folder) => (
          <li key={folder}>
            <Verbatim text={folder} />
          </li>
        ))}
      </ul>
    </section>
  )
}

const portText = (port: number | null) => (port === null ? 'Nenhuma' : String(port))

function Item({ item }: { item: RequestedItem }) {
  const { type, name, folder, command, port, files, needs, change, previous, restarts } = item
  return (
    <article className="request-item" aria-label={name} data-change={change}>
      <h4>
        <Verbatim text={name} className="plain" />
        <span>{type === 'service' ? 'Serviço' : 'Contêiner'}</span>
        <span className="request-tag">{changeNames[change]}</span>
      </h4>
      {restarts && <p className="request-restarts">Reinicia: está rodando agora e será parado antes.</p>}
      <dl>
        {command !== null && (
          <Fact name="Comando" before={previous && previous.command !== command && <Verbatim text={previous.command} />}>
            <Verbatim text={command} className="request-command" />
          </Fact>
        )}
        <Fact name="Pasta" before={previous && previous.folder !== folder && <Verbatim text={previous.folder} />}>
          <Verbatim text={folder} />
        </Fact>
        {(port !== null || (previous?.port ?? null) !== null) && (
          <Fact name="Porta" before={previous && previous.port !== port && portText(previous.port)}>
            {portText(port)}
          </Fact>
        )}
        {type === 'container' && <Files files={files} />}
        {needs.length > 0 && (
          <Fact name="Espera por">
            <Verbatim text={needs.join(', ')} className="plain" />
          </Fact>
        )}
      </dl>
    </article>
  )
}

function Files({ files }: { files: string[] }) {
  return (
    <Fact name="Arquivos do Compose">
      {files.length === 0 && 'Os que o Compose lê sozinho nesta pasta'}
      {files.map((file) => (
        <Verbatim key={file} text={file} />
      ))}
    </Fact>
  )
}

/** Something of the item, and what it was if it changes. */
function Fact({ name, before, children }: { name: string; before?: ReactNode; children: ReactNode }) {
  return (
    <div>
      <dt>{name}</dt>
      <dd>
        {children}
        {before && (
          <div className="request-before">
            <span>Antes</span> {before}
          </div>
        )}
      </dd>
    </div>
  )
}

/** One that the agent did not name, and that starts with the environment. */
function Other({ view: { name, service, target } }: { view: ItemView }) {
  const { state } = useStore()
  const folder = service ? folderOf(state, service) : target.type === 'container' ? target.folder : ''
  return (
    <article className="request-item" aria-label={name} data-change="same">
      <h4>
        <Verbatim text={name} className="plain" />
        <span>{target.type === 'service' ? 'Serviço' : 'Contêiner'}</span>
      </h4>
      <dl>
        {service && (
          <Fact name="Comando">
            <Verbatim text={service.command} className="request-command" />
          </Fact>
        )}
        <Fact name="Pasta">
          <Verbatim text={folder} />
        </Fact>
        {target.type === 'container' && <Files files={target.files} />}
      </dl>
    </article>
  )
}
