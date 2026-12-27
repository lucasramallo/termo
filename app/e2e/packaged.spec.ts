// The unpacked package of `npm run dist`, or an installation of it:
//   TERMO_PACKAGED="$PWD/dist/linux-unpacked/termo" npx playwright test packaged

import { readlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { expect, Termo, test } from './fixtures'

test('starts its own engine from resources and finds the session again', async ({}) => {
  const executablePath = process.env['TERMO_PACKAGED']!
  const termo = new Termo({ executablePath })
  try {
    await termo.launch()
    expect(await termo.app.evaluate(({ app }) => app.isPackaged)).toBe(true)
    await termo.addProject()
    await termo.newSession()
    await termo.run('echo packaged > out')
    await termo.expectFile('out', 'packaged\n')
    const engine = (await termo.enginePid())!
    expect(readlinkSync(`/proc/${engine}/exe`)).toBe(join(dirname(executablePath), 'resources/bin/termod'))

    await termo.close()
    await termo.launch()
    expect(await termo.enginePid()).toBe(engine)
    expect((await termo.state()).sessions).toMatchObject([{ status: 'running' }])
    await expect.poll(() => termo.screen()).toContain('echo packaged > out')
  } finally {
    await termo.dispose()
  }
})
