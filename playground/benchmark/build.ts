import type { Plugin } from 'vite'
import { build, loadConfigFromFile } from 'vite'

const { config } = (
  await loadConfigFromFile({
    command: 'build',
    mode: 'production',
  })
)!

// Exclude TypeScript checking from the measured build time
const plugins = config.plugins!.filter(plugin => (plugin as Plugin).name !== 'vite-plugin-checker')
switch (process.env.LEGACY_BENCH_MODE) {
  case 'legacy': {
  // @ts-expect-error ignore external types
    const { default: legacy } = await import('@vitejs/plugin-legacy')
    plugins.push(
      legacy({ modernPolyfills: true }),
    )
    break
  }
  case 'legacy-swc': {
  // @ts-expect-error ignore external types
    const { default: legacy } = await import('vite-plugin-legacy-swc')
    plugins.push(
      legacy({ modernPolyfills: true }),
    )
    break
  }
  default:
    break
}

await build({
  ...config,
  configFile: false,
  plugins,
})
