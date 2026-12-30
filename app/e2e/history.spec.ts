import { mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { atEachSize, expect, test } from './fixtures'

test('goes back to a conversation from the history', async ({ termo }) => {
  await termo.addProject()
  const { page } = termo
  const id = '6f1c2a9e-0b7d-4c55-9f0e-1a2b3c4d5e6f'
  const cwd = realpathSync(termo.project)
  const folder = join(termo.home, '.claude/projects', cwd.replaceAll(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(folder, { recursive: true })
  const entries = [
    { type: 'user', cwd, entrypoint: 'cli', message: { content: 'arruma o login' } },
    { type: 'ai-title', aiTitle: 'Correção do login' }
  ]
  writeFileSync(join(folder, `${id}.jsonl`), entries.map((entry) => `${JSON.stringify(entry)}\n`).join(''))

  const history = page.getByRole('navigation').getByRole('button', { name: 'Histórico' })
  await history.click()
  const row = page.getByRole('region', { name: 'Histórico' }).getByRole('button')
  await expect(row).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Filtrar conversas' })).toBeFocused()
  await atEachSize(termo, 'historico', () => expect(row).toBeVisible())
  await row.click()
  const pane = termo.pane('Correção do login')
  // It may not fit in one line.
  const shown = async () => (await termo.screen(pane)).replaceAll('\n', '')
  await expect.poll(shown).toContain(`fake claude ready --resume ${id}`)
  await expect(pane.locator('textarea')).toBeFocused()

  // It is open now, so the same one comes back.
  await history.click()
  await expect(page.getByRole('article', { name: 'Correção do login' })).toContainText('Aberta')
  await row.click()
  await expect(pane.locator('textarea')).toBeFocused()
  expect((await termo.state()).sessions).toHaveLength(1)
})
