// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '../test-support/fake-xterm'
import { App } from '../App'
import { createStore, type Store } from '../state/store'
import { FakeTermo, project, projectsIn, session, withAgent } from '../test-support/fake-termo'
import '../test-support/dialog'

describe('the areas in the window', () => {
  let termo: FakeTermo
  let store: Store
  const user = userEvent.setup()

  beforeEach(() => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Element.prototype.scrollIntoView = () => {}
    termo = new FakeTermo()
    termo.settings = { codexOwnProcess: true }
    termo.projects = projectsIn({ api: 'Essentia', web: 'Essentia', lokke: 'Pessoal', notas: null })
    termo.sessions = [
      session(1, 'api', { title: 'logs' }),
      session(2, 'web', { title: 'site' }),
      session(3, 'lokke', { title: 'docs', kind: 'claude', ...withAgent('needs') })
    ]
    termo.layout = {
      version: 1,
      projectId: 'api',
      open: ['api'],
      panes: { api: [1], web: [2], lokke: [3] },
      split: 0.5
    }
  })
  afterEach(() => {
    cleanup()
    store.stop()
    vi.restoreAllMocks()
  })

  async function start() {
    store = createStore(termo)
    store.start()
    render(<App store={store} />)
    await waitFor(() => expect(store.getState().phase).toBe('ready'))
  }
  const focusedTerminal = () => document.activeElement?.closest('section.pane')?.getAttribute('aria-label')
  const inTerminal = (title: string) => waitFor(() => expect(focusedTerminal()).toBe(title))
  const pressKey = (more: KeyboardEventInit = {}) =>
    fireEvent.keyDown(document.activeElement!, { code: 'KeyS', key: 'S', ctrlKey: true, shiftKey: true, ...more })
  const sidebar = () => within(screen.getByRole('navigation'))
  const selector = () => screen.getByRole('button', { name: /^Área: / })
  const menu = () => screen.queryByRole('menu')
  /** The names of all there is to choose, in order. */
  const items = () =>
    [...menu()!.querySelectorAll('[role^="menuitem"]')].map((item) => item.getAttribute('aria-label') ?? item.textContent)
  const item = (name: string | RegExp) =>
    [...menu()!.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((other) => {
      const label = other.getAttribute('aria-label') ?? other.textContent!
      return typeof name === 'string' ? label === name : name.test(label)
    })!
  const active = () => document.activeElement!.getAttribute('aria-label') ?? document.activeElement!.textContent
  const projects = () => [...document.querySelectorAll('.projects .project-name')].map(({ textContent }) => textContent)
  const dialog = (name: string) => within(screen.getByRole('dialog', { name }))
  const nameField = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Nome' })
  const box = (name: RegExp) => screen.getByRole<HTMLInputElement>('checkbox', { name })

  describe('the selector', () => {
    it('takes the place of the name, and lists the areas with their projects', async () => {
      await start()
      expect(selector().textContent).toBe('Todas as áreas')
      expect(selector().title).toBe('Área: Todas as áreas (Ctrl+Shift+S)')
      expect(selector().getAttribute('aria-keyshortcuts')).toBe('Control+Shift+S')
      expect(sidebar().queryByText('Termo')).toBeNull()
      await user.click(selector())
      expect(items()).toEqual([
        'Todas as áreas, 4 projetos',
        'Essentia, 2 projetos',
        'Editar Essentia',
        'Pessoal, 1 projeto',
        'Editar Pessoal',
        'Nova área'
      ])
      expect(item(/^Todas/).getAttribute('aria-checked')).toBe('true')
      expect(item(/^Essentia/).getAttribute('aria-checked')).toBe('false')
    })

    it('shows only the projects of the area, with the focus in its terminal', async () => {
      await start()
      await user.click(selector())
      await user.click(item(/^Pessoal/))
      expect(menu()).toBeNull()
      expect([selector().textContent, projects()]).toEqual(['Pessoal', ['lokke']])
      await inTerminal('docs')
      await user.click(selector())
      await user.click(item(/^Todas/))
      expect(projects()).toEqual(['api', 'web', 'lokke', 'notas'])
      await inTerminal('docs')
    })

    it('is only the name of Termo without projects, or with an engine that has no areas', async () => {
      termo.projects = [project('api')]
      await start()
      expect(sidebar().getByText('Termo')).toBeTruthy()
      expect(screen.queryByRole('button', { name: /^Área/ })).toBeNull()
      await inTerminal('logs')
      expect(pressKey()).toBe(false)
      expect(menu()).toBeNull()
      fireEvent.contextMenu(sidebar().getByRole('button', { name: 'api' }), { button: 2 })
      expect(menu()).toBeNull()
      act(() => termo.emit({ event: 'project.removed', data: { id: 'api' } }))
      expect(sidebar().getByText('Termo')).toBeTruthy()
    })

    it('says only which area it is while there is no engine', async () => {
      termo.layout!.area = 'Essentia'
      await start()
      act(() => termo.crash())
      expect(screen.queryByRole('button', { name: /^Área/ })).toBeNull()
      expect([sidebar().getByText('Essentia').className, projects()]).toEqual(['name', ['api', 'web']])
    })

    it('closes when its button is clicked again', async () => {
      await start()
      await user.click(selector())
      expect(selector().getAttribute('aria-expanded')).toBe('true')
      await user.click(selector())
      expect(menu()).toBeNull()
      expect(document.activeElement).toBe(selector())
    })
  })

  describe('with the keyboard', () => {
    it('opens with its key on the area chosen, and Esc goes back to the terminal', async () => {
      termo.layout!.area = 'Essentia'
      await start()
      await inTerminal('logs')
      expect(pressKey()).toBe(false)
      await waitFor(() => expect(menu()).toBeTruthy())
      expect(active()).toBe('Essentia, 2 projetos')
      pressKey()
      expect(termo.called('input')).toEqual([])
      await user.keyboard('{Escape}')
      expect(menu()).toBeNull()
      await inTerminal('logs')
    })

    it('follows the mouse only when it moves', async () => {
      await start()
      await inTerminal('logs')
      pressKey()
      fireEvent.mouseEnter(item(/^Pessoal/))
      expect(active()).toBe('Todas as áreas, 4 projetos')
      fireEvent.mouseMove(item(/^Pessoal/))
      expect(active()).toBe('Pessoal, 1 projeto')
    })

    it('chooses with the arrows and Enter', async () => {
      await start()
      await inTerminal('logs')
      pressKey()
      await user.keyboard('{ArrowDown}{ArrowDown}{Enter}')
      expect(store.getState().layout).toMatchObject({ area: 'Pessoal', projectId: 'lokke' })
      await inTerminal('docs')
      // From the first to the last, and around.
      pressKey()
      await user.keyboard('{Home}{ArrowUp}')
      expect(active()).toBe('Nova área')
      await user.keyboard('{ArrowDown}')
      expect(active()).toBe('Todas as áreas, 4 projetos')
    })

    it('reaches the pencil to the right, and comes back', async () => {
      await start()
      await inTerminal('logs')
      pressKey()
      await user.keyboard('{ArrowRight}')
      expect(active()).toBe('Todas as áreas, 4 projetos')
      await user.keyboard('{ArrowDown}{ArrowRight}')
      expect(active()).toBe('Editar Essentia')
      await user.keyboard('{ArrowLeft}')
      expect(active()).toBe('Essentia, 2 projetos')
      await user.keyboard('{ArrowRight}{ArrowDown}')
      expect(active()).toBe('Pessoal, 1 projeto')
      await user.keyboard('{ArrowRight}{Enter}')
      expect(nameField().value).toBe('Pessoal')
      expect(document.activeElement).toBe(nameField())
      await user.keyboard('{Escape}')
      expect(screen.queryByRole('dialog')).toBeNull()
      await inTerminal('logs')
    })

    it('opens in Agora, and stays there', async () => {
      await start()
      act(() => store.actions.openNow())
      pressKey()
      await user.keyboard('{End}{ArrowUp}{Enter}')
      expect(store.getState()).toMatchObject({ view: 'now', layout: { area: 'Pessoal' } })
    })

    it('keeps the focus in the menu when the area under it is gone', async () => {
      await start()
      await inTerminal('logs')
      pressKey()
      await user.keyboard('{End}{ArrowUp}')
      expect(active()).toBe('Pessoal, 1 projeto')
      act(() => termo.changeArea({ name: 'Pessoal', previous: 'Pessoal', projects: [] }))
      expect(active()).toBe('Todas as áreas, 4 projetos')
    })
  })

  describe('creating and editing', () => {
    const openNew = async () => {
      await user.click(selector())
      await user.click(item('Nova área'))
    }

    it('creates an area with the projects marked, saying where each comes from', async () => {
      await start()
      await openNew()
      expect(document.activeElement).toBe(nameField())
      expect(screen.getAllByRole('checkbox').map((one) => one.closest('label')!.textContent)).toEqual([
        'apiEssentia',
        'webEssentia',
        'lokkePessoal',
        'notas'
      ])
      await user.click(box(/^lokke/))
      expect(box(/^lokke/).closest('label')!.textContent).toBe('lokkeSai de Pessoal')
      await user.click(box(/^notas/))
      await user.type(nameField(), '  Estudos {Enter}')
      expect(termo.called('setArea')).toEqual([[{ name: 'Estudos', projects: ['lokke', 'notas'] }]])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect([selector().textContent, projects()]).toEqual(['Estudos', ['lokke', 'notas']])
      await inTerminal('docs')
    })

    it('says what is wrong with the name or the list, and goes on from there', async () => {
      await start()
      await openNew()
      const save = () => user.click(screen.getByRole('button', { name: 'Criar área' }))
      const problem = () => screen.getByRole('alert').textContent
      await save()
      expect(problem()).toBe('O nome da área precisa ter de 1 a 40 caracteres.')
      expect(document.activeElement).toBe(nameField())
      await user.type(nameField(), 'essentia')
      await user.click(box(/^notas/))
      await save()
      expect(problem()).toBe('Já existe uma área com esse nome.')
      await user.clear(nameField())
      await user.type(nameField(), 'Estudos')
      await user.click(box(/^notas/))
      await save()
      expect(problem()).toBe('Marque pelo menos um projeto.')
      expect(termo.called('setArea')).toEqual([])
      await user.click(box(/^notas/))
      termo.errors.setArea = 'Não foi possível salvar os projetos: disco cheio'
      await save()
      await waitFor(() => expect(problem()).toBe(termo.errors.setArea))
      expect(nameField().value).toBe('Estudos')
      delete termo.errors.setArea
      await save()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('renames an area and changes its projects', async () => {
      await start()
      await user.click(selector())
      await user.click(item('Editar Essentia'))
      dialog('Editar área')
      expect(screen.getAllByRole<HTMLInputElement>('checkbox').map(({ checked }) => checked)).toEqual([true, true, false, false])
      await user.click(box(/^web/))
      await user.click(box(/^lokke/))
      await user.clear(nameField())
      await user.type(nameField(), 'ESSENTIA')
      await user.click(screen.getByRole('button', { name: 'Salvar' }))
      expect(termo.called('setArea')).toEqual([[{ name: 'ESSENTIA', previous: 'Essentia', projects: ['api', 'lokke'] }]])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(selector().textContent).toBe('Todas as áreas')
    })

    it('saves what another window did meanwhile with the projects not touched here', async () => {
      await start()
      act(() => store.actions.openArea('Essentia'))
      await user.click(box(/^web/))
      act(() => termo.changeArea({ name: 'Trabalho', previous: 'Essentia', projects: ['api', 'web', 'notas'] }))
      expect(box(/^web/).checked).toBe(false)
      expect(box(/^notas/).checked).toBe(true)
      await user.click(screen.getByRole('button', { name: 'Salvar' }))
      expect(termo.called('setArea')).toEqual([[{ name: 'Trabalho', previous: 'Trabalho', projects: ['api', 'notas'] }]])
    })

    it('follows a new name given by another window until the person writes one', async () => {
      await start()
      act(() => store.actions.openArea('Essentia'))
      act(() => termo.changeArea({ name: 'Trabalho', previous: 'Essentia', projects: ['api', 'web'] }))
      expect(nameField().value).toBe('Trabalho')
      await user.type(nameField(), ' 2')
      act(() => termo.changeArea({ name: 'Casa', previous: 'Trabalho', projects: ['api', 'web'] }))
      expect(nameField().value).toBe('Trabalho 2')
      await user.clear(nameField())
      expect(nameField().value).toBe('')
      await user.type(nameField(), 'Fim{Enter}')
      expect(termo.called('setArea')).toEqual([[{ name: 'Fim', previous: 'Casa', projects: ['api', 'web'] }]])
    })

    it('does not take the Enter that opened it, still held down', async () => {
      await start()
      act(() => store.actions.openArea('Essentia'))
      expect(fireEvent.keyDown(nameField(), { key: 'Enter', repeat: true })).toBe(false)
      expect(fireEvent.keyDown(nameField(), { key: 'Enter' })).toBe(true)
      expect(fireEvent.keyDown(nameField(), { key: 'a', repeat: true })).toBe(true)
    })

    it('asks before deleting, and keeps what was typed if the person gives up', async () => {
      await start()
      act(() => store.actions.openArea('Pessoal'))
      await user.type(nameField(), ' 2')
      await user.click(screen.getByRole('button', { name: 'Excluir área' }))
      const question = 'Excluir a área Pessoal? Os projetos continuam no Termo, sem área.'
      await user.click(dialog(question).getByRole('button', { name: 'Cancelar' }))
      expect(termo.called('setArea')).toEqual([])
      expect(nameField().value).toBe('Pessoal 2')
      await user.click(screen.getByRole('button', { name: 'Excluir área' }))
      termo.errors.setArea = 'A área não existe mais.'
      await user.click(dialog(question).getByRole('button', { name: 'Excluir' }))
      expect((await screen.findByRole('alert')).textContent).toBe('A área não existe mais.')
      delete termo.errors.setArea
      await user.click(screen.getByRole('button', { name: 'Excluir área' }))
      await user.click(dialog(question).getByRole('button', { name: 'Excluir' }))
      expect(termo.called('setArea').at(-1)).toEqual([{ name: 'Pessoal', previous: 'Pessoal', projects: [] }])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(projects()).toEqual(['api', 'web', 'lokke', 'notas'])
      await inTerminal('logs')
    })

    it('sends once, however many times it is asked while waiting', async () => {
      await start()
      act(() => store.actions.openArea('Pessoal'))
      const reply = Promise.withResolvers<{ ok: true; value: undefined }>()
      const setArea = vi.spyOn(termo, 'setArea').mockReturnValue(reply.promise)
      await user.type(nameField(), '{Enter}{Enter}')
      await user.click(screen.getByRole('button', { name: 'Excluir área' }))
      expect(setArea).toHaveBeenCalledTimes(1)
      expect(screen.getByRole('dialog', { name: 'Editar área' })).toBeTruthy()
      await act(async () => reply.resolve({ ok: true, value: undefined }))
      expect(screen.queryByRole('dialog')).toBeNull()
    })
  })

  describe('moving a project', () => {
    const openMenu = (name: string) =>
      fireEvent.contextMenu(sidebar().getByRole('button', { name }), { button: 2, clientX: 40, clientY: 200 })

    it('moves it with a right click, marking where it is', async () => {
      await start()
      openMenu('web')
      expect(menu()!.getAttribute('aria-label')).toBe('Mover web para área')
      expect(menu()!.textContent).toContain('Mover para área')
      expect(items()).toEqual(['Essentia', 'Pessoal', 'Nenhuma', 'Nova área'])
      expect(item('Essentia').getAttribute('aria-checked')).toBe('true')
      await user.click(item('Pessoal'))
      expect(termo.called('setArea')).toEqual([[{ name: 'Pessoal', previous: 'Pessoal', projects: ['web', 'lokke'] }]])
      openMenu('web')
      await user.click(item('Nenhuma'))
      expect(termo.called('setArea').at(-1)).toEqual([{ name: 'Pessoal', previous: 'Pessoal', projects: ['lokke'] }])
      openMenu('web')
      expect(item('Nenhuma').getAttribute('aria-checked')).toBe('true')
    })

    it('starts a new area with the project already marked', async () => {
      await start()
      openMenu('notas')
      await user.click(item('Nova área'))
      expect(screen.getAllByRole<HTMLInputElement>('checkbox').filter(({ checked }) => checked)).toEqual([box(/^notas/)])
      await user.type(nameField(), 'Estudos{Enter}')
      expect(termo.called('setArea')).toEqual([[{ name: 'Estudos', projects: ['notas'] }]])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      // The screen stays as it was.
      expect(store.getState().layout).toMatchObject({ projectId: 'api' })
      expect(selector().textContent).toBe('Todas as áreas')
    })

    it('tells apart an area with the name of an item', async () => {
      termo.projects = projectsIn({ api: 'Nenhuma', web: 'Todas as áreas' })
      await start()
      openMenu('api')
      expect(items()).toEqual(['Nenhuma', 'Todas as áreas', 'Nenhuma', 'Nova área'])
      await user.keyboard('{Escape}')
      await user.click(selector())
      expect(items()).toHaveLength(6)
    })

    it('is of the project, and not of its sessions', async () => {
      await start()
      openMenu('logs')
      expect(items()).toEqual(['Renomear'])
    })
  })

  describe('Agora', () => {
    const page = () => within(screen.getByRole('region', { name: 'Agora' }))
    const enter = () => user.click(sidebar().getByRole('button', { name: /^Agora/ }))

    it('has only the area, and says who waits outside it, with a way there', async () => {
      termo.layout!.area = 'Essentia'
      await start()
      await enter()
      expect(within(page().getByRole('group', { name: 'Projetos' })).getAllByRole('button')).toHaveLength(2)
      expect(page().queryByRole('article', { name: 'docs' })).toBeNull()
      expect(page().getByText('Nenhum agent aberto nesta área.')).toBeTruthy()
      expect(page().getByText('1 sessão espera você em outra área')).toBeTruthy()
      // The side bar counts them all.
      expect(sidebar().getByRole('button', { name: 'Agora, 1 sessão precisa de você' })).toBeTruthy()
      await user.click(page().getByRole('button', { name: 'Ver todas' }))
      expect(store.getState()).toMatchObject({ view: 'now', layout: { area: null, projectId: 'api' } })
      expect(page().getByRole('article', { name: 'docs' })).toBeTruthy()
      expect(page().queryByText(/em outra área/)).toBeNull()
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Agora' })))
    })

    it('says nothing when the one that waits is there', async () => {
      termo.layout = { ...termo.layout!, area: 'Pessoal', projectId: 'lokke' }
      await start()
      await enter()
      expect(page().getByText('Uma sessão espera você')).toBeTruthy()
      expect(page().queryByRole('button', { name: 'Ver todas' })).toBeNull()
    })
  })

  it('finds everything in the search, and goes to the area of what it opens', async () => {
    termo.layout!.area = 'Essentia'
    await start()
    await inTerminal('logs')
    act(() => store.actions.openSearch())
    await user.keyboard('docs{Enter}')
    await inTerminal('docs')
    expect([selector().textContent, projects()]).toEqual(['Pessoal', ['lokke']])
  })
})
