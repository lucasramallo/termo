import { type DragEvent, type MouseEvent, useEffect, useRef, useState } from 'react'
import { type Project, type Session } from '../../../shared/api'
import { COLORS } from '../../../shared/protocol'
import { colorNames, exitLabel, folderHint, kindNames, kinds, percentLabel, sessionNotes, shownKind, waitingLabel } from '../labels'
import { knowsAreas, listAreas } from '../state/areas'
import { showsUnread, waitingCount } from '../state/attention'
import { highestLimit, useLimitsClock } from '../state/limits'
import { environmentState, shownEnvironments } from '../state/environments'
import { requestOf } from '../state/requests'
import { serviceStatus } from '../state/services'
import { ariaKeysOf, hintProps, keysOf } from '../state/shortcuts'
import {
  currentProject,
  focusedPane,
  showsPanel,
  showsPanes,
  sessionsOf,
  shownProjects,
  useStore,
  useStoreContext,
  viewedSession
} from '../state/store'
import { AreaSelector } from './AreaSelector'
import { Icon } from './Icon'
import { Menu, type MenuAnchor, type MenuItem } from './Menu'
import { MenuButton } from './MenuButton'
import { useServiceControls } from './Services'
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
          <MonitorButton />
          {state.canResume && (
            <button
              className="row"
              aria-current={state.view === 'history' ? 'page' : undefined}
              title="Voltar a uma conversa do Claude Code"
              onClick={actions.openHistory}
            >
              <Icon name="history" size={16} />
              Histórico
            </button>
          )}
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
  const waiting = waitingCount(state.sessions, state.requests)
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

/** With the highest of the limits, once it is near the end, and a sign if an environment has something that failed. */
function MonitorButton() {
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const lists = [...(state.limits ?? []), state.codexLimits.limits]
  const now = useLimitsClock(lists)
  const highest = highestLimit(lists, now)
  const broken = shownEnvironments(state).find((view) => environmentState(view).status === 'failed')
  const signals = [
    broken ? `falha no ambiente ${broken.environment.name}` : '',
    highest ? `limite do ${kindNames[highest.agent]} em ${percentLabel(highest.percent)}` : ''
  ].filter(Boolean)
  const signal = signals.join(', ')
  return (
    <button
      className="row now-button"
      aria-label={signal ? `Monitor, ${signal}` : 'Monitor'}
      aria-current={state.view === 'monitor' ? 'page' : undefined}
      {...hintProps(signal ? `Monitor. ${signal[0]!.toUpperCase()}${signal.slice(1)}` : 'Monitor', 'toggle-monitor', platform)}
      onClick={actions.openMonitor}
    >
      <Icon name="monitor" size={16} />
      <span className="name">Monitor</span>
      {broken && <StatusGlyph status="failed" size={14} decorative />}
      {highest && (
        <span className="badge" data-level={highest.level}>
          {percentLabel(highest.percent)}
        </span>
      )}
    </button>
  )
}

function ProjectItem({ project }: { project: Project }) {
  const { state, actions } = useStore()
  const { id, name, path, color } = project
  const sessions = sessionsOf(state, id)
  /** The one being dragged in this list, and the one under it. */
  const [drag, setDrag] = useState<{ id: number; over?: number } | null>(null)
  const open = state.layout.open.includes(id)
  const current = currentProject(state)?.id === id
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
        // None of its sessions is on screen to be marked.
        data-current={(current && state.view === 'project' && showsPanel(state)) || undefined}
        onContextMenu={(event) => {
          if (hasAreas) setMenu(anchorOf(event, button.current!))
        }}
      >
        <button
          ref={button}
          className="project-name"
          title={path}
          aria-label={unread ? `${fullName}, sessão não lida` : fullName}
          aria-current={(state.view === 'project' && current) || undefined}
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
          {sessions.map((session, at) => {
            const from = drag ? sessions.findIndex((other) => other.id === drag.id) : -1
            const moves = from !== -1 && from !== at
            return (
              <SessionItem
                key={session.id}
                session={session}
                at={at}
                count={sessions.length}
                drop={moves && drag!.over === session.id ? (from < at ? 'after' : 'before') : undefined}
                onDragStart={() => setDrag({ id: session.id })}
                onDragOver={(event) => {
                  // Not what comes from another list, a pane or outside the window.
                  if (from === -1) return
                  event.preventDefault()
                  if (drag!.over !== session.id) setDrag({ ...drag!, over: session.id })
                }}
                onDrop={(event) => {
                  event.preventDefault()
                  if (moves) actions.moveSession(drag!.id, at)
                  setDrag(null)
                }}
                onDragEnd={() => setDrag(null)}
              />
            )
          })}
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

/** Creates without the dialog: the project is known, and the menu asks for the kind. A service needs the dialog. */
function NewSessionButton({ projectId, label }: { projectId: string; label: string }) {
  const { state, actions } = useStore()
  const items: MenuItem[] = kinds.map((kind) => ({
    label: kindNames[kind],
    icon: kind,
    run: () => void actions.createSession(projectId, kind)
  }))
  if (state.services !== null) {
    items.push({ label: kindNames.service, icon: 'service', run: () => actions.openNewService(projectId) })
  }
  return <MenuButton className="reveal" label={label} title="Nova sessão neste projeto" icon="plus" items={items} />
}

interface SessionItemProps {
  session: Session
  /** From 0, among the `count` of its project. */
  at: number
  count: number
  /** Where the one being dragged would go. */
  drop: 'before' | 'after' | undefined
  onDragStart: () => void
  onDragOver: (event: DragEvent) => void
  onDrop: (event: DragEvent) => void
  onDragEnd: () => void
}

function SessionItem(props: SessionItemProps) {
  const { session, at, count, drop } = props
  const { state, actions } = useStore()
  const { platform } = useStoreContext().api
  const { id, title, status, agent } = session
  const kind = shownKind(session)
  const rename = useRename(session)
  const current =
    showsPanes(state) && currentProject(state)?.id === session.projectId && focusedPane(state) === id
  const [menu, setMenu] = useState<MenuAnchor | null>(null)
  /** The list of colors, which takes the place of the menu. */
  const [colors, setColors] = useState<MenuAnchor | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const refocus = useRef(false)
  const exited = status === 'exited'
  const notes = sessionNotes(session)
  const service = session.serviceId != null ? serviceStatus(session) : undefined
  // Even if no agent is known to be waiting for it.
  const calls = requestOf(state.requests, id) ? 'needs' : agent?.status

  // After the field gives its place back to the button.
  useEffect(() => {
    if (!rename.editing && refocus.current) button.current?.focus()
    refocus.current = false
  }, [rename.editing])

  // None with an engine that would not keep it.
  const colorEntry = (anchor: MenuAnchor): MenuItem[] =>
    session.color === undefined ? [] : [{ label: 'Cor…', run: () => setColors(anchor) }]

  const moveEntries: MenuItem[] = [
    ...(at > 0 ? [{ label: 'Mover para cima', run: () => actions.moveSession(id, at - 1) }] : []),
    ...(at < count - 1 ? [{ label: 'Mover para baixo', run: () => actions.moveSession(id, at + 1) }] : [])
  ]

  if (rename.editing) {
    return (
      <li className="row session" data-color={session.color ?? undefined}>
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
      data-status={calls}
      data-color={session.color ?? undefined}
      data-drop={drop}
      draggable
      onDragStart={(event) => {
        event.dataTransfer.effectAllowed = 'move'
        event.dataTransfer.setData('application/x-termo-session', String(id))
        props.onDragStart()
      }}
      onDragOver={props.onDragOver}
      onDrop={props.onDrop}
      onDragEnd={props.onDragEnd}
      onContextMenu={(event) => setMenu(anchorOf(event, button.current!))}
    >
      <button
        ref={button}
        className="session-name"
        title={`${title}${notes.length > 0 ? ` (${notes.join(', ').toLowerCase()})` : ''}\nClique duas vezes ou ${keysOf('rename-selected', platform)} para ${service ? 'editar' : 'renomear'}`}
        aria-current={current || undefined}
        aria-keyshortcuts={ariaKeysOf('rename-selected', platform)}
        onClick={() => actions.showSession(id)}
        onDoubleClick={rename.start}
        onKeyDown={rename.onKeyDown}
      >
        <Icon name={kind} size={13} />
        <span className="name">{title}</span>
        {exited && service !== 'stopped' && <span className="hint">{exitLabel(session)}</span>}
        {showsUnread(session, viewedSession(state)) && <span className="unread-dot" role="img" aria-label="Não lida" />}
        {calls && <StatusGlyph status={calls} size={13} />}
        {service && <StatusGlyph status={service} size={13} />}
      </button>
      <button
        className="icon-button reveal rename-button"
        aria-label={`${service ? 'Editar' : 'Renomear'} ${title}`}
        title={service ? 'Editar serviço' : 'Renomear sessão'}
        onClick={rename.start}
      >
        <Icon name="pencil" size={12} />
      </button>
      <button
        className="icon-button reveal"
        aria-label={`${exited ? 'Fechar' : 'Encerrar'} ${title}`}
        {...hintProps(exited ? 'Fechar sessão' : 'Encerrar sessão', current ? 'close-session' : undefined, platform)}
        onClick={() => actions.requestCloseSession(id)}
      >
        <Icon name="close" size={12} />
      </button>
      {menu && session.serviceId != null && (
        <ServiceMenu
          id={session.serviceId}
          session={session}
          anchor={menu}
          extra={[...colorEntry(menu), ...moveEntries]}
          onClose={() => setMenu(null)}
        />
      )}
      {menu && session.serviceId == null && (
        <Menu
          label={`Ações de ${title}`}
          anchor={menu}
          items={[{ label: 'Renomear', run: rename.start }, ...colorEntry(menu), ...moveEntries]}
          onClose={() => setMenu(null)}
        />
      )}
      {colors && (
        <Menu
          label={`Cor de ${title}`}
          title="Cor"
          anchor={colors}
          items={[null, ...COLORS].map((color) => ({
            label: color ? colorNames[color] : 'Sem cor',
            swatch: color,
            checked: color === session.color,
            run: () => void actions.colorSession(id, color)
          }))}
          onClose={() => setColors(null)}
        />
      )}
    </li>
  )
}

interface ServiceMenuProps {
  id: string
  session: Session
  anchor: MenuAnchor
  /** After what is of the service. */
  extra: MenuItem[]
  onClose: () => void
}

function ServiceMenu({ id, session, anchor, extra, onClose }: ServiceMenuProps) {
  const { actions } = useStoreContext()
  const { toggle, restart } = useServiceControls(id, session)
  const items: MenuItem[] = [
    { id: 'toggle', label: toggle.label, run: toggle.run },
    ...(restart ? [{ label: restart.label, run: restart.run }] : []),
    { label: 'Editar', run: () => actions.openService(id) },
    ...extra
  ]
  return (
    <Menu
      label={`Ações de ${session.title}`}
      anchor={anchor}
      // Not one that would do nothing.
      items={toggle.disabled ? items.slice(1) : items}
      onClose={onClose}
    />
  )
}
