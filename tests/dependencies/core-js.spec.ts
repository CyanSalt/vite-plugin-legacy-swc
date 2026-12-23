import { glob, readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Literal } from 'acorn'
import { parse } from 'acorn'
import esquery from 'esquery'
import { expect, test } from 'vitest'

test('excludes exactly the proposal polyfills that still implement standardized APIs', async () => {
  const dir = join(dirname(fileURLToPath(import.meta.resolve('core-js/package.json'))), 'modules')
  const stable = await Array.fromAsync(glob('es.*.js', { cwd: dir }))
  const obsolete = new Set<string>()
  for await (const filename of glob('esnext.*.js', { cwd: dir })) {
    const specifier = basename(filename, extname(filename))
    const prefix = `es.${specifier.slice('esnext.'.length)}.`
    const alternatives = stable
      .filter(name => name.startsWith(prefix))
      .map(name => join(dir, name))
    if (alternatives.length) {
      const file = join(dir, filename)
      const ast = parse(
        await readFile(file, 'utf8'),
        { ecmaVersion: 'latest' },
      ) as Parameters<typeof esquery>[0]
      const requires = esquery(
        ast,
        'CallExpression[callee.name="require"] > Literal.arguments',
      ) as Literal[]
      let forwarding = false
      if (requires.length === 1 && typeof requires[0].value === 'string') {
        const resolved = createRequire(file).resolve(requires[0].value)
        if (alternatives.includes(resolved)) {
          forwarding = true
        }
      }
      if (!forwarding) {
        obsolete.add(specifier)
      }
    }
  }
  expect(obsolete).toEqual(new Set([
    'esnext.set.difference',
    'esnext.set.intersection',
    'esnext.set.is-disjoint-from',
    'esnext.set.is-subset-of',
    'esnext.set.is-superset-of',
    'esnext.set.symmetric-difference',
    'esnext.set.union',
  ]))
})
