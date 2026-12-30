import { expect, test } from './fixtures'

test('names and colors a session, and copies from its menu', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession()
  const { page } = termo
  const sidebar = page.getByRole('navigation')

  await sidebar.getByRole('button', { name: /^Terminal/ }).hover()
  await sidebar.getByRole('button', { name: 'Renomear Terminal' }).click()
  await page.getByRole('textbox', { name: 'Nome da sessão' }).fill('deploy da api')
  await page.keyboard.press('Enter')
  await sidebar.getByRole('button', { name: /^deploy da api/ }).click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Cor…' }).click()
  await page.getByRole('menuitemradio', { name: 'Roxo' }).click()
  await expect.poll(async () => (await termo.state()).sessions[0]).toMatchObject({ title: 'deploy da api', color: 'purple' })

  const pane = termo.pane('deploy da api')
  await pane.locator('.xterm-screen').click()
  await termo.run("clear; printf '  The engine keeps sessions alive\\n'")
  await expect.poll(() => termo.screen(pane)).toContain('sessions alive')
  await pane.locator('.xterm-screen').click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Selecionar tudo' }).click()
  await pane.locator('.xterm-screen').click({ button: 'right' })
  await expect(page.getByRole('menuitem', { name: /^Copiar limpo/ })).toBeVisible()
  await page.getByRole('menuitem', { name: /^Copiar limpo/ }).click()
  await expect
    .poll(() => termo.app.evaluate(({ clipboard }) => clipboard.readText()))
    .toContain('The engine keeps sessions alive')
})

test('keeps the order that the person gave to the sessions', async ({ termo }) => {
  await termo.addProject()
  await termo.newSession('Terminal', 'um')
  await termo.newSession('Terminal', 'dois')
  const names = () => termo.page.locator('.sessions .session-name .name').allTextContents()
  const row = (name: string) => termo.page.locator('.sessions li', { hasText: name })
  await row('dois').dragTo(row('um'))
  await expect.poll(names).toEqual(['dois', 'um'])

  await termo.close()
  await termo.launch()
  await expect.poll(names).toEqual(['dois', 'um'])
})
