import { createContext, runInContext } from 'node:vm'
import virtual from '@rollup/plugin-virtual'
import { build as rollupViteBuild } from 'rollup-vite'
import type { Rollup } from 'vite'
import { build as rolldownViteBuild } from 'vite'
import { expect, test } from 'vitest'
import legacy from '../../src'
import { createSystemJSContext, getOutputs } from './helpers'

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('automatically polyfills APIs used by the application on $bundler', async ({ bundler, build }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `window.foo = () => Object.fromEntries([['bar', 42]])`,
      }),
      legacy({
        targets: 'IE 11',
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
  const chunks = outputs.filter(chunk => chunk.type === 'chunk')
  const entry = chunks.find(chunk => chunk.isEntry && !chunk.fileName.includes('polyfills-'))!
  const polyfill = chunks.find(chunk => chunk.fileName.includes('polyfills-'))!
  expect(polyfill).toBeDefined()

  const { loadScript, load, evaluate } = await createSystemJSContext(outputs)
  evaluate(`delete Object.fromEntries`)
  await load(entry)
  // Polyfills should be moved into the polyfill chunk
  expect(evaluate(`Object.fromEntries`)).toBe(undefined)

  loadScript(polyfill)
  expect(evaluate(`window.foo()`)).toEqual({ bar: 42 })
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('automatically polyfills APIs introduced by lowering syntax on $bundler (#30)', async ({ bundler, build }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `window.foo = value => [...value]`,
      }),
      legacy({
        targets: 'IE 11',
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
  const chunks = outputs.filter(chunk => chunk.type === 'chunk')
  const entry = chunks.find(chunk => chunk.isEntry && !chunk.fileName.includes('polyfills-'))!
  const polyfill = chunks.find(chunk => chunk.fileName.includes('polyfills-'))!
  expect(polyfill).toBeDefined()

  const { loadScript, load, evaluate } = await createSystemJSContext(outputs)
  evaluate(`delete Array.from`)
  loadScript(polyfill)
  await load(entry)
  expect(evaluate(`window.foo(new Set([1, 2]))`)).toEqual([1, 2])
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('automatic modern polyfills preserve native standard Set methods on $bundler (#31)', async ({ bundler, build }) => {
  const methods = [
    'union',
    'intersection',
    'difference',
    'symmetricDifference',
    'isSubsetOf',
    'isSupersetOf',
    'isDisjointFrom',
  ]
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `
          const set = new Set();
          ${methods.map(method => `set.${method}(set);`).join('\n')}
        `,
      }),
      legacy({
        renderLegacyChunks: false,
        modernPolyfills: true,
        modernTargets: 'Chrome 100',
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
  const polyfill = outputs.find((chunk): chunk is Rollup.OutputChunk => {
    return chunk.type === 'chunk' && chunk.fileName.includes('polyfills-')
  })!

  const context = createContext()
  const originals = methods.map(method => runInContext(`Set.prototype.${method}`, context))
  runInContext(polyfill.code, context)
  for (const [index, method] of methods.entries()) {
    expect(runInContext(`Set.prototype.${method}`, context), method).toBe(originals[index])
  }
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('initializes the compressed Symbol polyfill without native Symbol on $bundler', async ({ bundler, build }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': '',
      }),
      legacy({
        targets: 'IE 11',
        polyfills: ['es.symbol'],
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify: 'terser',
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  const outputs = getOutputs(result)
  const polyfill = outputs.find((output): output is Rollup.OutputChunk => {
    return output.type === 'chunk' && output.fileName.includes('polyfills-')
  })!
  const context = createContext({ Symbol: undefined })
  runInContext(`
    this.window = this
    this.self = this
  `, context)
  runInContext(polyfill.code, context)
  expect(runInContext(`Symbol('test').description`, context)).toBe('test')
})
