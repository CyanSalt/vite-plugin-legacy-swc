import { createContext, runInContext } from 'node:vm'
import virtual from '@rollup/plugin-virtual'
import { parse } from 'acorn'
import { build as rollupViteBuild } from 'rollup-vite'
import { minify } from 'terser'
import type { Rollup } from 'vite'
import { build as rolldownViteBuild } from 'vite'
import { expect, test, vi } from 'vitest'
import legacy from '../../src'
import { createSystemJSContext, getOutputs } from './helpers'

vi.mock(import('terser'), async importOriginal => {
  const terser = await importOriginal()
  return { ...terser, minify: vi.fn(terser.minify) }
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild, minify: true },
  { bundler: 'rollup', build: rollupViteBuild, minify: false },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: undefined },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: true },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: false },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: 'terser' },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: 'oxc' },
])('selects the legacy chunk minifier on $bundler with minify: $minify', async ({ bundler, build, minify: minifyOptions }) => {
  const result = await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `
          window.bar = foo;
          window.baz = () => import('./lazy.js')
        `,
        'lazy.js': `export const qux = 42`,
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
      minify: minifyOptions as never,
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

  const dynamic = outputs.find((chunk): chunk is Rollup.OutputChunk => {
    return chunk.type === 'chunk' && chunk.isDynamicEntry
  })!

  if (minifyOptions !== 'oxc') {
    expect(() => parse(entry.code, { ecmaVersion: 5 })).not.toThrow()
    expect(() => parse(dynamic.code, { ecmaVersion: 5 })).not.toThrow()
  }

  const { load, evaluate } = await createSystemJSContext(outputs, {
    foo: 1,
  })
  await load(entry)
  if (minifyOptions === false) {
    expect(evaluate(`window.bar`)).toBe(1)
  } else if (minifyOptions !== 'oxc') {
    expect(evaluate(`window.bar`)).toBe(2)
  }
  await expect(evaluate(`window.baz().then(({ qux }) => qux)`)).resolves.toBe(42)
})

test.each([
  { bundler: 'rollup', build: rollupViteBuild },
  { bundler: 'rolldown', build: rolldownViteBuild },
])('runs Terser on the modern entry only on $bundler', async ({ bundler, build }) => {
  const mocked = vi.mocked(minify)
  mocked.mockClear()
  await build({
    configFile: false,
    logLevel: 'silent',
    plugins: [
      virtual({
        'entry.js': `window.foo = import.meta.env.LEGACY`,
      }),
      legacy({
        polyfills: false,
        externalSystemJS: true,
      }) as never,
    ],
    build: {
      write: false,
      minify: 'terser',
      // Keep Terser in the test thread so its calls reach the spy.
      terserOptions: {
        maxWorkers: 0,
      },
      [bundler === 'rollup' ? 'rollupOptions' : 'rolldownOptions']: {
        input: 'entry.js',
      },
    },
  })
  expect(mocked).toHaveBeenCalledTimes(1)
  expect(mocked.mock.calls[0][0]).toMatch(/window\.foo\s*=\s*false\b/)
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
  { bundler: 'rollup', build: rollupViteBuild, minify: true },
  { bundler: 'rollup', build: rollupViteBuild, minify: false },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: undefined },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: true },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: false },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: 'terser' },
  { bundler: 'rolldown', build: rolldownViteBuild, minify: 'oxc' },
])('selects the legacy polyfill minifier on $bundler with minify: $minify', async ({ bundler, build, minify: minifyOptions }) => {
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
      minify: minifyOptions as never,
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
  if (minifyOptions !== false && minifyOptions !== 'oxc') {
    expect(runInContext('Math.sign', context)).toBe('polyfill-probe')
  }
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
