import { readFile } from 'node:fs/promises'
import { SourceMap } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import virtual from '@rollup/plugin-virtual'
import { getLineInfo } from 'acorn'
import { build as rollupViteBuild } from 'rollup-vite'
import type { Rollup } from 'vite'
import { build as rolldownViteBuild } from 'vite'
import { expect, test } from 'vitest'
import legacy from '../../src'
import { getOutputs } from './helpers'

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('maps a compressed legacy dynamic chunk back to its source on $bundler', async ({ bundler, build }) => {
  const root = join(import.meta.dirname, './fixtures/sourcemap/')
  const lazy = await readFile(join(root, 'lazy.js'), 'utf8')
  const result = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [
      legacy({
        targets: 'IE 11',
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify: 'terser',
      sourcemap: true,
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: join(root, 'entry.js'),
      },
    },
  })
  const outputs = getOutputs(result)
  const chunk = outputs.find((item): item is Rollup.OutputChunk => {
    return item.type === 'chunk' && item.isDynamicEntry
  })!

  expect(chunk.map!.sourcesContent).toContain(lazy)

  const sourcemap = new SourceMap(JSON.parse(chunk.map!.toString()))
  const generatedOffset = chunk.code.indexOf('flatMap')
  expect(generatedOffset).toBeGreaterThan(0)
  const generated = getLineInfo(chunk.code, generatedOffset)
  const expected = getLineInfo(lazy, lazy.indexOf('flatMap'))

  expect(sourcemap.findOrigin(generated.line, generated.column + 1)).toMatchObject({
    fileName: expect.stringMatching(/(?:^|\/)lazy\.js$/),
    lineNumber: expected.line,
    columnNumber: expected.column + 1,
  })
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild, minify: false },
  { bundler: 'rollup', build: rollupViteBuild, minify: true },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: false },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: true },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: 'terser' },
])('maps legacy polyfill code back to its source on $bundler with minify: $minify', async ({ bundler, build, minify }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': '',
      }),
      legacy({
        polyfills: ['es.math.sign'],
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify: minify as never,
      sourcemap: true,
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  const outputs = getOutputs(result)
  const polyfill = outputs.find((output): output is Rollup.OutputChunk => {
    return output.type === 'chunk' && output.fileName.includes('polyfills-')
  })!
  const map = outputs.find((output): output is Rollup.OutputAsset => {
    return output.type === 'asset' && output.fileName === `${polyfill.fileName}.map`
  })!
  const sourcemap = new SourceMap(JSON.parse(String(map.source)))
  const source = await readFile(fileURLToPath(import.meta.resolve('core-js/internals/math-sign.js')), 'utf8')
  const mathSignRE = /Math\.sign\s*\|\|/

  const generatedOffset = polyfill.code.search(mathSignRE)
  expect(generatedOffset).toBeGreaterThanOrEqual(0)
  const generated = getLineInfo(polyfill.code, generatedOffset)
  const expectedOffset = source.search(mathSignRE)
  expect(expectedOffset).toBeGreaterThanOrEqual(0)
  const expected = getLineInfo(source, expectedOffset)

  expect(sourcemap.findOrigin(generated.line, generated.column + 1)).toMatchObject({
    fileName: expect.stringMatching(/(?:^|\/)core-js\/internals\/math-sign\.js$/),
    lineNumber: expected.line,
    columnNumber: expected.column + 1,
  })
})
