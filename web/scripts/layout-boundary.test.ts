// @vitest-environment node
import { globSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import { parseSync } from 'vite'
import { expect, it } from 'vitest'

it('clients import the layout entry point; layout modules do not import back through it', () => {
  const violations: string[] = []
  for (const file of globSync('src/**/*.{ts,tsx}')) {
    const path = file.replaceAll("\\", "/")
    const inside = path.startsWith('src/layout/')
    const source = readFileSync(path, 'utf8')
    const { staticImports, staticExports, dynamicImports } = parseSync(path, source).module
    const specifiers = [
      ...staticImports.map((i) => i.moduleRequest.value),
      ...staticExports.flatMap((e) => e.entries.flatMap((entry) => entry.moduleRequest?.value ?? [])),
      ...dynamicImports.map((i) => source.slice(i.moduleRequest.start + 1, i.moduleRequest.end - 1)),
    ]
    for (const fileName of specifiers) {
      if (!fileName.startsWith('.')) continue
      const target = posix.join(posix.dirname(path), fileName).replace(/\.tsx?$/, '')
      const entry = target === 'src/layout' || target === 'src/layout/index'
      if (inside ? entry : target.startsWith('src/layout/') && !entry) {
        violations.push(`${path}: ${fileName}`)
      }
    }
  }
  expect(violations).toEqual([])
})
