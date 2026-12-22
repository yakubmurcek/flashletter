// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const root = process.cwd()

/** Every page route of the app, e.g. app/(auth)/login/page.tsx → /login. */
const routes = readdirSync(join(root, 'app'), { recursive: true, encoding: 'utf8' })
  .filter((file) => /(^|\/)page\.tsx$/.test(file))
  .map((file) => {
    const parts = file.split('/').slice(0, -1)
    return `/${parts.filter((part) => !/^\(.*\)$/.test(part)).join('/')}`
  })
  .sort()

it('the layout check visits every page of the app, or says why not', () => {
  const list = JSON.parse(readFileSync(join(root, 'quality', 'pages.json'), 'utf8')) as {
    pages: { path: string }[]
    notChecked: Record<string, string>
  }
  const visited = list.pages.map((page) => page.path.split('?')[0])
  expect([...visited, ...Object.keys(list.notChecked)].sort()).toEqual(routes)
})
