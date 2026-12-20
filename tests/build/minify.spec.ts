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
])('applies build.terserOptions when SWC minifies legacy chunks on $bundler', async ({ bundler, build }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `window.bar = foo`,
      }),
      legacy({
        polyfills: false,
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify: 'terser',
      terserOptions: {
        compress: {
          global_defs: { foo: 2 },
        },
      },
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  const outputs = getOutputs(result)
  const entry = outputs.find((chunk): chunk is Rollup.OutputChunk => {
    return chunk.type === 'chunk' && chunk.isEntry
  })!

  const { load, evaluate } = await createSystemJSContext(outputs, {
    foo: 1,
  })
  await load(entry)
  expect(evaluate(`window.bar`)).toBe(2)
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('prints a compact legacy entry with compression and mangling disabled on $bundler', async ({ bundler, build }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `
          window.foo = function (barBazQuxQuux) {
            debugger;
            return barBazQuxQuux + 1;
          };
        `,
      }),
      legacy({
        polyfills: false,
        externalSystemJS: true,
        renderModernChunks: false,
      }) as never,
    ],
    build: {
      write: false,
      minify: 'terser',
      terserOptions: {
        compress: false,
        mangle: false,
      },
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  const outputs = getOutputs(result)
  const entry = outputs.find((chunk): chunk is Rollup.OutputChunk => {
    return chunk.type === 'chunk' && chunk.isEntry
  })!

  // compression is off
  expect(entry.code).toMatch(/\bdebugger\b/)
  // mangling is off
  expect(entry.code).toContain('barBazQuxQuux')
  // minification is on
  expect(entry.code.trim()).not.toContain('\n')
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('minifies legacy polyfill chunks with SWC on $bundler', async ({ bundler, build }) => {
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
      minify: 'terser',
      terserOptions: {
        compress: {
          global_defs: { 'Math.sign': 'polyfill-probe' },
        },
      },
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
  runInContext(`
    this.window = this
    this.self = this
    delete Math.sign
  `, context)
  runInContext(polyfill.code, context)
  expect(runInContext('Math.sign', context)).toBe('polyfill-probe')
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('ignores maxWorkers when SWC minifies polyfills on $bundler', async ({ bundler, build }) => {
  await expect(build({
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
      minify: 'terser',
      terserOptions: {
        maxWorkers: 1,
      },
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })).resolves.toBeDefined()
})
