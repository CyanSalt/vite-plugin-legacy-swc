import { once } from 'node:events'
import { join } from 'node:path'
import virtual from '@rollup/plugin-virtual'
import { build as rollupViteBuild } from 'rollup-vite'
import type { Rollup } from 'vite'
import { build as rolldownViteBuild } from 'vite'
import { expect, test } from 'vitest'
import legacy from '../../src'
import { createFakeWorker, createSystemJSContext, getOutputs } from './helpers'

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('preserves syntax supported by the legacy target on $bundler', async ({ bundler, build }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `window.foo = value => [...value]`,
      }),
      legacy({
        targets: 'Chrome 90',
        polyfills: false,
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify: false,
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  const outputs = getOutputs(result)
  const entry = outputs.find((chunk): chunk is Rollup.OutputChunk => {
    return chunk.type === 'chunk' && chunk.isEntry
  })!
  expect(entry.code).toMatch(/\[\s*\.\.\.[$\w]+\s*\]/)
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild, minify: false },
  { bundler: 'rollup', build: rollupViteBuild, minify: true },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: false },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: true },
])('preserves an overflowing numeric literal on $bundler with minify: $minify (#34)', async ({ bundler, build, minify }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `window.foo = 1e500`,
      }),
      legacy({
        targets: ['iOS >= 10', 'Android >= 5'],
        polyfills: false,
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify,
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  const outputs = getOutputs(result)
  const entry = outputs.find((chunk): chunk is Rollup.OutputChunk => {
    return chunk.type === 'chunk' && chunk.isEntry
  })!
  const { load, evaluate } = await createSystemJSContext(outputs)
  await load(entry)
  expect(evaluate('window.foo')).toBe(Infinity)
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('loads a dynamic legacy chunk through SystemJS on $bundler', async ({ bundler, build }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `window.foo = () => import('./lazy.js')`,
        'lazy.js': `export const bar = 42`,
      }),
      legacy({
        polyfills: false,
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify: false,
      modulePreload: false,
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  const outputs = getOutputs(result)
  const chunks = outputs.filter(chunk => chunk.type === 'chunk')
  const entry = chunks.find(chunk => chunk.isEntry)!
  expect(chunks.some(chunk => chunk.isDynamicEntry)).toBe(true)

  const { load, evaluate } = await createSystemJSContext(outputs)
  await load(entry)
  await expect(evaluate(`window.foo().then(({ bar }) => bar)`)).resolves.toBe(42)
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('exchanges a message with a Worker from a legacy entry on $bundler', async ({ bundler, build }) => {
  const root = join(import.meta.dirname, './fixtures/worker/')
  const result = await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [
      legacy({
        polyfills: false,
        externalSystemJS: true,
      }) as never,
    ],
    build: {
      write: false,
      minify: false,
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: join(root, 'entry.js'),
      },
    },
  })
  const outputs = getOutputs(result)
  const chunks = outputs.filter(chunk => chunk.type === 'chunk')
  const entry = chunks.find(chunk => chunk.isEntry && chunk.fileName.includes('-legacy'))!

  using worker = createFakeWorker(outputs)
  const { load, evaluate } = await createSystemJSContext(outputs, {
    Worker: worker.constructor,
  })
  await Promise.all([
    load(entry),
    once(worker.self, 'message', { signal: AbortSignal.timeout(2000) }),
  ])
  expect(evaluate(`window.foo`)).toBe(42)
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('isolates lowered helpers from the global scope when compressing a legacy entry on $bundler', async ({ bundler, build }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `
          async function run() {
            return await Promise.resolve(42)
          }
          window.foo = run();
        `,
      }),
      legacy({
        targets: 'IE 11',
        polyfills: false,
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify: 'terser',
      terserOptions: { mangle: false },
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  const outputs = getOutputs(result)
  const entry = outputs.find((chunk): chunk is Rollup.OutputChunk => {
    return chunk.type === 'chunk' && chunk.isEntry
  })!

  // syntax has been transformed
  expect(entry.code).not.toMatch(/\bawait\b/)

  const { load, evaluate } = await createSystemJSContext(outputs)
  const globalKeys = evaluate(`Object.keys(globalThis)`) as string[]
  await load(entry)

  await expect(evaluate(`window.foo`)).resolves.toBe(42)
  // No helpers are leaked into global scope such as `asyncGeneratorStep`
  expect(evaluate(`Object.keys(globalThis).filter(key => key !== 'foo')`)).toEqual(globalKeys)
})
