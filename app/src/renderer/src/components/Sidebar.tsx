import { type MouseEvent, useEffect, useRef, useState } from 'react'
import type { Project, Session } from '../../../shared/api'
import { exitDescription, exitLabel, folderHint, kindNames, kinds, shownKind, statusNames, waitingLabel } from '../labels'
import { knowsAreas, listAreas } from '../state/areas'
import { showsUnread, waitingCount } from '../state/attention'
import { ariaKeysOf, hintProps, keysOf } from '../state/shortcuts'
import { currentProject, focusedPane, shownProjects, useStore, useStoreContext, viewedSession } from '../state/store'
import { AreaSelector } from './AreaSelector'
import { Icon } from './Icon'
import { Menu, type MenuAnchor, type MenuItem } from './Menu'
import { RenameField, useRename } from './SessionTitle'
import { StatusGlyph } from './StatusGlyph'
import { UpdateNotice } from './UpdateNotice'

export function Sidebar() {
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const { phase, projects } = state
  return (
    <nav className="sidebar" aria-label="Projetos e sessões">
      <div className="brand">
        <AreaSelector />
        {phase === 'ready' && <SearchButton />}
      </div>
      {phase === 'ready' && (
        <div className="sidebar-actions">
          <NowButton />
          {projects.length > 0 && (
            <button
              className="row"
              {...hintProps('Nova sessão', 'new-session', platform)}
              onClick={actions.openNewSession}
            >
              <Icon name="plus" size={16} />
              Nova sessão
            </button>
          )}
          <button className="row" onClick={() => void actions.addProject()}>
            <Icon name="folder" size={16} />
            Adicionar projeto
          </button>
        </div>
      )}
      {projects.length > 0 && (
        <>
          <h2>Projetos</h2>
          <ul className="projects">
            {shownProjects(state).map((project) => (
              <ProjectItem key={project.id} project={project} />
            ))}
          </ul>
        </>
      )}
      {phase === 'ready' && <UpdateNotice />}
      {phase === 'ready' && (
        <div className="sidebar-actions sidebar-end">
          <button
            className="row"
            {...hintProps('Configurações', 'settings', platform)}
            aria-haspopup="dialog"
            onClick={actions.openSettings}
          >
            <Icon name="settings" size={16} />
            Configurações
          </button>
          <button
            className="shortcuts-button"
            aria-label="Atalhos do teclado"
            {...hintProps('Atalhos do teclado', 'shortcuts', platform)}
            aria-haspopup="dialog"
            onClick={actions.openShortcuts}
          >
            <Icon name="keyboard" size={16} />
          </button>
        </div>
      )}
    </nav>
  )
}

function SearchButton() {
  const { api, actions } = useStoreContext()
  return (
    <button
      className="search-button"
      aria-label="Buscar"
      {...hintProps('Buscar', 'search', api.platform)}
      aria-haspopup="dialog"
      onClick={actions.openSearch}
    >
      <Icon name="search" size={16} />
    </button>
  )
}

function NowButton() {
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const waiting = waitingCount(state.sessions)
  return (
    <button
      className="row now-button"
      aria-label={waiting > 0 ? `Agora, ${waitingLabel(waiting)}` : 'Agora'}
      aria-current={state.view === 'now' ? 'page' : undefined}
      {...hintProps('Agora', 'toggle-now', platform)}
      onClick={actions.openNow}
    >
      <Icon name="now" size={16} />
      <span className="name">Agora</span>
      {waiting > 0 && <span className="badge">{waiting}</span>}
    </button>
  )
}

function ProjectItem({ project }: { project: Project }) {
  const { state, actions } = useStore()
  const { id, name, path, color } = project
  const sessions = state.sessions.filter(({ projectId }) => projectId === id)
  const open = state.layout.open.includes(id)
  // Open, each session shows its own.
  const unread = !open && sessions.some((session) => showsUnread(session, viewedSession(state)))
  const hint = folderHint(project, state.projects)
  // With the path in the names of the actions too, if the folder name is not enough.
  const fullName = hint === undefined ? name : `${name}, ${hint}`
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const hasAreas = state.phase === 'ready' && knowsAreas(state.projects)
  const move = (label: string, area: string | null): MenuItem => ({
    label,
    checked: area === project.area,
    run: () => void actions.moveToArea(id, area)
  })
  return (
    <li>
      <div
        className="row project"
        onContextMenu={(event) => {
          if (hasAreas) setMenu(anchorOf(event, button.current!))
        }}
      >
        <button
          ref={button}
          className="project-name"
          title={path}
          aria-label={unread ? `${fullName}, sessão não lida` : fullName}
          aria-current={(state.view === 'project' && currentProject(state)?.id === id) || undefined}
          onClick={() => actions.selectProject(id)}
        >
          <span className="swatch" style={{ color }} />
          <span className="name">{name}</span>
          {hint !== undefined && <span className="hint">{hint}</span>}
          {unread && <span className="unread-dot" />}
        </button>
        {state.phase === 'ready' && (
          <>
            <NewSessionButton projectId={id} label={`Nova sessão em ${fullName}`} />
            <button
              className="icon-button reveal"
              aria-label={`Remover ${fullName}`}
              title="Remover projeto (a pasta continua)"
              onClick={() => actions.requestRemoveProject(id)}
            >
              <Icon name="close" size={12} />
            </button>
          </>
        )}
        <button
          className="toggle"
          aria-label={`${open ? 'Fechar' : 'Abrir'} ${fullName}`}
          aria-expanded={open}
          onClick={() => actions.toggleProject(id)}
        >
          <Icon name={open ? 'chevron-down' : 'chevron-right'} size={12} />
        </button>
        {menu && (
          <Menu
            label={`Mover ${fullName} para área`}
            title="Mover para área"
            anchor={menu}
            items={[
              ...listAreas(state.projects).map((area) => ({ ...move(area.name, area.name), id: `area ${area.name}` })),
              move('Nenhuma', null)
            ]}
            end={[{ label: 'Nova área', icon: 'plus', run: () => actions.openArea(null, id) }]}
            onClose={() => setMenu(null)}
          />
        )}
      </div>
      {open && sessions.length > 0 && (
        <ul className="sessions">
          {sessions.map((session) => (
            <SessionItem key={session.id} session={session} />
          ))}
        </ul>
      )}
    </li>
  )
}

/** Where the menu of a row opens, which is at the cursor. */
function anchorOf(event: MouseEvent<HTMLElement>, name: HTMLElement): MenuAnchor {
  event.preventDefault()
  // From the keyboard there is no cursor: it goes by the row.
  const byMouse = event.button === 2 || event.ctrlKey
  const { left, top, bottom } = byMouse
    ? { left: event.clientX, top: event.clientY, bottom: event.clientY }
    : event.currentTarget.getBoundingClientRect()
  return { opener: (event.target as Element).closest('button') ?? name, left, top, bottom }
}

/** Creates without the dialog: the project is known, and the menu asks for the kind. */
function NewSessionButton({ projectId, label }: { projectId: string; label: string }) {
  const { actions } = useStore()
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  return (
    <>
      <button
        className="icon-button reveal"
        aria-label={label}
        title="Nova sessão neste projeto"
        aria-haspopup="menu"
        aria-expanded={menu !== null}
        onMouseDown={(event) => {
          // Taking the focus would close the menu, and the click open it again.
          if (menu) event.preventDefault()
        }}
        onClick={({ currentTarget: opener }) => {
          const { left, top, bottom } = opener.getBoundingClientRect()
          setMenu(menu ? null : { opener, left, top: top - 4, bottom: bottom + 4 })
          if (menu) opener.focus()
        }}
      >
        <Icon name="plus" size={14} />
      </button>
      {menu && (
        <Menu
          label={label}
          anchor={menu}
          items={kinds.map((kind) => ({
            label: kindNames[kind],
            icon: kind,
            run: () => void actions.createSession(projectId, kind)
          }))}
          onClose={() => setMenu(null)}
        />
      )}
    </>
  )
}

function SessionItem({ session }: { session: Session }) {
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const { id, title, status, agent } = session
  const kind = shownKind(session)
  const rename = useRename(session)
  const current =
    state.view === 'project' && currentProject(state)?.id === session.projectId && focusedPane(state) === id
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  const exited = status === 'exited'
  const notes = [agent ? statusNames[agent.status] : '', exited ? exitDescription(session) : ''].filter(Boolean)

  // After the field gives its place back to the button.
  useEffect(() => {
    if (!rename.editing && refocus.current) button.current?.focus()
    refocus.current = false
  }, [rename.editing])

  if (rename.editing) {
    return (
      <li className="row session">
        <Icon name={kind} size={13} />
        <RenameField
          title={title}
          onFinish={(value) => {
            // Not if it finished because the focus went elsewhere.
            refocus.current = document.activeElement instanceof HTMLInputElement
            rename.finish(value)
          }}
        />
      </li>
    )
  }
  return (
    <li
      className="row session"
      data-exited={exited || undefined}
      data-status={agent?.status}
      onContextMenu={(event) => setMenu(anchorOf(event, button.current!))}
    >
      <button
        ref={button}
        className="session-name"
        title={`${title}${notes.length > 0 ? ` (${notes.join(', ').toLowerCase()})` : ''}\nClique duas vezes ou ${keysOf('rename-selected', platform)} para renomear`}
        aria-current={current || undefined}
        aria-keyshortcuts={ariaKeysOf('rename-selected', platform)}
        onClick={() => actions.showSession(id)}
        onDoubleClick={rename.start}
        onKeyDown={rename.onKeyDown}
      >
        <Icon name={kind} size={13} />
        <span className="name">{title}</span>
        {exited && <span className="hint">{exitLabel(session)}</span>}
        {showsUnread(session, viewedSession(state)) && <span className="unread-dot" role="img" aria-label="Não lida" />}
        {agent && <StatusGlyph status={agent.status} size={13} />}
      </button>
      <button
        className="icon-button reveal"
        aria-label={`${exited ? 'Fechar' : 'Encerrar'} ${title}`}
        {...hintProps(exited ? 'Fechar sessão' : 'Encerrar sessão', current ? 'close-session' : undefined, platform)}
        onClick={() => actions.requestCloseSession(id)}
      >
        <Icon name="close" size={12} />
      </button>
      {menu && (
        <Menu
          label={`Ações de ${title}`}
          anchor={menu}
          items={[{ label: 'Renomear', run: rename.start }]}
          onClose={() => setMenu(null)}
        />
      )}
    </li>
  )
}
