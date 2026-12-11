// @vitest-environment node
import { globSync, readFileSync } from 'node:fs'
import { posix } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

it('clients import the layout entry point; layout modules do not import back through it', () => {
  const violations: string[] = []
  for (const file of globSync('src/**/*.{ts,tsx}')) {
    const path = file.replaceAll("\\", "/")
    const inside = path.startsWith('src/layout/')
    const { importedFiles } = ts.preProcessFile(readFileSync(path, 'utf8'))
    for (const { fileName } of importedFiles) {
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
