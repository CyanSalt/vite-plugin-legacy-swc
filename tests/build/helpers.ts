import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import type { Context } from 'node:vm'
import { createContext, runInContext } from 'node:vm'
import type { build as rollupViteBuild } from 'rollup-vite'
import type { build as rolldownViteBuild, Rollup } from 'vite'

export function getOutputs(
  result: Awaited<ReturnType<typeof rollupViteBuild>> | Awaited<ReturnType<typeof rolldownViteBuild>>,
) {
  return ((Array.isArray(result) ? result : [result]) as Rollup.RolldownOutput[])
    .flatMap(({ output }) => output)
}

export async function createSystemJSContext(
  outputs: (Rollup.OutputChunk | Rollup.OutputAsset)[],
  globals?: Context,
) {
  const context = createContext({
    ...globals,
    URL,
    __importScript(url: string) {
      const name = new URL(url).pathname.slice(1)
      const chunk = outputs.find((item): item is Rollup.OutputChunk => item.type === 'chunk' && item.fileName === name)
      loadScript(chunk!)
    },
  })
  function loadScript(chunk: Rollup.OutputChunk) {
    runInContext(chunk.code, context, { filename: chunk.fileName })
  }
  runInContext(`
    this.self = this
    this.window = this
  `, context)
  runInContext(
    await readFile(fileURLToPath(import.meta.resolve('systemjs/dist/system.js')), 'utf8'),
    context,
  )
  runInContext(`
    System.instantiate = url => {
      __importScript(url)
      return System.getRegister()
    }
  `, context)
  const load = async (chunk: Rollup.OutputChunk) => {
    await runInContext(
      `System.import(${JSON.stringify(`https://localhost/${chunk.fileName}`)})`,
      context,
    )
  }
  const evaluate = (code: string) => runInContext(code, context)
  return {
    loadScript,
    load,
    evaluate,
  }
}

export function createFakeWorker(
  outputs: (Rollup.OutputChunk | Rollup.OutputAsset)[],
) {
  const { port1, port2 } = new MessageChannel()
  const constructor = function (url: URL) {
    const name = url.pathname.slice(1)
    const worker = outputs.find((item): item is Rollup.OutputAsset => item.type === 'asset' && item.fileName === name)!
    runInContext(String(worker.source), createContext({ self: port2 }), { filename: name })
    return port1
  }
  const dispose = () => {
    port1.close()
    port2.close()
  }
  return {
    constructor,
    self: port1,
    [Symbol.dispose]: dispose,
  }
}
