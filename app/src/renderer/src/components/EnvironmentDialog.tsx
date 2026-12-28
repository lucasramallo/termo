import { useEffect, useId, useRef, useState } from 'react'
import type { Container } from '../../../shared/api'
import { listLabel } from '../labels'
import { type Choice, choicesOf, dependentsOf, type Draft, draftOf, itemsOf, mark, setNeed } from '../state/environment-draft'
import { plain } from '../state/search'
import { useStore, useStoreContext } from '../state/store'
import { Icon } from './Icon'
import { Modal } from './Modal'
import { intoSight } from './ServiceFields'

/** With more than these, there is a field to find one. */
const MANY = 8

/** Null until Docker answers, or the reason why it gave none. */
type Found = { containers: Container[]; failure: string | null } | null

/** Creates or edits an environment: its name, what is in it, and what each one depends on. */
export function EnvironmentDialog({ id }: { id: string | null }) {
  const { state, actions } = useStore()
  const { api } = useStoreContext()
  const labelId = useId()
  const field = useRef<HTMLInputElement>(null)
  // As it was when the dialog opened: what the person sees is what is saved.
  const [environment] = useState(() => state.environments?.find((each) => each.id === id))
  const [name, setName] = useState(environment?.name ?? '')
  const [draft, setDraft] = useState<Draft>(() => draftOf(environment))
  const [expanded, setExpanded] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<Found>(null)
  const [tries, setTries] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    let isOver = false
    void api.listContainers().then((result) => {
      if (isOver) return
      setFound(result.ok ? { containers: result.value, failure: null } : { containers: [], failure: result.message })
    })
    return () => {
      isOver = true
    }
  }, [api, tries])

  const choices = choicesOf(state.projects, state.services ?? [], found?.containers ?? [], environment)
  const chosen = choices.filter((choice) => draft.has(choice.id))
  const words = plain(query).split(/\s+/).filter(Boolean)
  const matches = choices.filter((choice) => words.every((word) => plain(`${choice.name} ${choice.group}`).includes(word)))
  const groups = Map.groupBy(matches, ({ group }) => group)

  const save = async () => {
    if (saving) return
    setSaving(true)
    // What is wrong is told again, and seen, even if it is the same.
    setProblem(null)
    setProblem(await actions.saveEnvironment(id, name, itemsOf(draft, choices, environment)))
    setSaving(false)
  }

  return (
    <Modal className="area-dialog environment-dialog" labelledBy={`${labelId}-title`} onDismiss={actions.dismissDialog}>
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
        <h2 id={`${labelId}-title`}>{id === null ? 'Novo ambiente' : 'Editar ambiente'}</h2>
        <label className="field">
          Nome
          <input
            ref={field}
            type="text"
            autoComplete="off"
            spellCheck={false}
            data-autofocus
            aria-describedby={problem === null ? undefined : `${labelId}-problem`}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <fieldset className="area-projects">
          <legend>O que sobe junto{chosen.length > 0 && ` (${chosen.length})`}</legend>
          {choices.length > MANY && (
            <input
              className="choice-filter"
              type="text"
              aria-label="Filtrar por nome ou projeto"
              placeholder="Filtrar por nome ou projeto"
              autoComplete="off"
              spellCheck={false}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                // It is not done yet.
                if (event.key === 'Enter') event.preventDefault()
              }}
            />
          )}
          <div className="choices-list">
            {[...groups].map(([group, members]) => (
              <div key={group} role="group" aria-label={group}>
                <p className="choice-group">{group}</p>
                {members.map((choice) => (
                  <ChoiceRow
                    key={choice.id}
                    choice={choice}
                    draft={draft}
                    chosen={chosen}
                    expanded={expanded === choice.id}
                    onExpand={(open) => setExpanded(open ? choice.id : null)}
                    onChange={setDraft}
                  />
                ))}
              </div>
            ))}
            {choices.length > 0 && matches.length === 0 && <p className="choice-note">Nada com esse nome.</p>}
            {choices.length === 0 && found !== null && (
              <p className="choice-note">
                Nenhum serviço ou contêiner ainda. Adicione um serviço no Painel de um projeto, ou crie os contêineres com o
                Docker Compose.
              </p>
            )}
            <div role="status">{found === null && <p className="choice-note">Procurando contêineres…</p>}</div>
            {found !== null && found.failure !== null && (
              <div className="choice-note choice-failure">
                <p>Os contêineres não puderam ser listados. {found.failure}</p>
                <button
                  className="secondary"
                  type="button"
                  onClick={() => {
                    setFound(null)
                    setTries(tries + 1)
                    // This button is gone.
                    field.current?.focus()
                  }}
                >
                  Tentar de novo
                </button>
              </div>
            )}
          </div>
        </fieldset>
        {problem !== null && (
          <p ref={intoSight} id={`${labelId}-problem`} className="error" role="alert">
            {problem}
          </p>
        )}
        <div className="dialog-buttons">
          <button className="primary" type="submit" aria-disabled={saving || undefined}>
            {id === null ? 'Criar ambiente' : 'Salvar'}
          </button>
          <button className="quiet" type="button" onClick={actions.dismissDialog}>
            Cancelar
          </button>
        </div>
      </form>
    </Modal>
  )
}

interface ChoiceProps {
  choice: Choice
  draft: Draft
  /** All that is marked, also what the filter hides. */
  chosen: Choice[]
  expanded: boolean
  onExpand: (open: boolean) => void
  onChange: (draft: Draft) => void
}

function ChoiceRow({ choice, draft, chosen, expanded, onExpand, onChange }: ChoiceProps) {
  const { id, name, about } = choice
  const needs = draft.get(id)
  const needed = chosen.filter((other) => needs?.includes(other.id))
  const dependents = dependentsOf(draft, id)
  const possible = chosen.filter((other) => !dependents.has(other.id))
  const dependent = chosen.filter((other) => other.id !== id && dependents.has(other.id))
  const listId = useId()
  // Two of them may have the same name.
  const label = (other: Choice) =>
    chosen.some(({ id, name }) => id !== other.id && name === other.name) ? `${other.name} (${other.group})` : other.name
  return (
    <div className="choice" data-marked={needs !== undefined || undefined}>
      <label title={about}>
        <input type="checkbox" checked={needs !== undefined} onChange={(event) => onChange(mark(draft, id, event.target.checked))} />
        <span className="name">{name}</span>
      </label>
      {needs !== undefined && chosen.length > 1 && (
        <button
          className="choice-needs"
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? listId : undefined}
          aria-label={`Do que ${name} depende: ${needed.length > 0 ? listLabel(needed.map(label)) : 'de nada'}`}
          onClick={() => onExpand(!expanded)}
        >
          <Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={12} />
          <span className="name">{needed.length > 0 ? `Depende de ${listLabel(needed.map(label))}` : 'Não depende de nada'}</span>
        </button>
      )}
      {needs !== undefined && chosen.length > 1 && expanded && (
        <div id={listId} className="choice-options" role="group" aria-label={`${name} depende de`}>
          {possible.map((other) => (
            <label key={other.id}>
              <input
                type="checkbox"
                checked={needs.includes(other.id)}
                onChange={(event) => onChange(setNeed(draft, id, other.id, event.target.checked))}
              />
              <span className="name">{label(other)}</span>
            </label>
          ))}
          {dependent.length > 0 && (
            <p>
              {listLabel(dependent.map(label))} {dependent.length === 1 ? 'já depende' : 'já dependem'} de {name}.
            </p>
          )}
        </div>
      )}
    </div>
  )
}
