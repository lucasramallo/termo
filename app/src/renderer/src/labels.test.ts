import { expect, it } from 'vitest'
import { folderHint } from './labels'
import { project } from './test-support/fake-termo'

it('folderHint uses as much of the path as needed, and nothing for a unique name', () => {
  const paths = ['/a/loja/src/api', '/a/banco/src/api', '/a/web', '/api', 'C:\\x\\api']
  const projects = paths.map((path, i) => ({ ...project(String(i), path), name: path.split(/[\\/]/).at(-1)! }))
  expect(projects.map((item) => folderHint(item, projects))).toEqual(['loja/src', 'banco/src', undefined, '/api', 'x'])
})
