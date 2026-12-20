import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build as rollupViteBuild } from 'rollup-vite'
import { build as rolldownViteBuild } from 'vite'
import { expect, test } from 'vitest'

test('rollup-vite playground should work', async () => {
  const res = await rollupViteBuild({
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../playground/rollup-vite'),
    logLevel: 'silent',
  })
  expect(res).toBeTruthy()
})

test('rolldown-vite playground should work', async () => {
  const res = await rolldownViteBuild({
    root: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../playground/rolldown-vite'),
    logLevel: 'silent',
  })
  expect(res).toBeTruthy()
})
