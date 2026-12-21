import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import remapping from '@jridgewell/remapping'
import type {
  EnvConfig,
  JsMinifyOptions,
  Statement,
  Plugin as SwcPlugin,
} from '@swc/core'
import browserslist from 'browserslist'
import MagicString from 'magic-string'
import colors from 'picocolors'
import type {
  BuildOptions,
  HtmlTagDescriptor,
  Plugin,
  ResolvedConfig,
  Rollup,
  TerserOptions,
} from 'vite'
import { build, normalizePath } from 'vite'
import {
  createModernChunkLegacyGuard,
  detectModernBrowserCode,
  dynamicFallbackInlineCode,
  legacyEntryId,
  legacyPolyfillId,
  safari10NoModuleFix,
  systemJSInlineCode,
} from './snippets'
import type { Options } from './types'

// lazy load swc since it's not used during dev
// eslint-disable-next-line @typescript-eslint/consistent-type-imports
let loadedSwc: Promise<typeof import('@swc/core')> | undefined
async function loadSwc() {
  return (loadedSwc ??= import('@swc/core'))
}

// The requested module 'browserslist' is a CommonJS module
// which may not support all module.exports as named exports
const { loadConfig: browserslistLoadConfig } = browserslist

// Duplicated from build.ts in Vite Core, at least while the feature is experimental
// We should later expose this helper for other plugins to use
function toOutputFilePathInHtml({
  filename,
  type,
  hostId,
  hostType,
  config,
  toRelative,
}: {
  filename: string,
  type: 'asset' | 'public',
  hostId: string,
  hostType: 'js' | 'css' | 'html',
  config: ResolvedConfig,
  toRelative: (filename: string, importer: string) => string,
}): string {
  const { renderBuiltUrl } = config.experimental
  let relative = config.base === '' || config.base === './'
  if (renderBuiltUrl) {
    const result = renderBuiltUrl(filename, {
      hostId,
      hostType,
      type,
      ssr: Boolean(config.build.ssr),
    })
    if (typeof result === 'object') {
      if (result.runtime) {
        throw new Error(
          `{ runtime: "${result.runtime}" } is not supported for assets in ${hostType} files: ${filename}`,
        )
      }
      if (typeof result.relative === 'boolean') {
        relative = result.relative
      }
    } else if (result) {
      return result
    }
  }
  if (relative && !config.build.ssr) {
    return toRelative(filename, hostId)
  } else {
    return joinUrlSegments(config['decodedBase'] ?? config.base, filename)
  }
}
function getBaseInHTML(urlRelativePath: string, config: ResolvedConfig) {
  // Prefer explicit URL if defined for linking to assets and public files from HTML,
  // even when base relative is specified
  return config.base === './' || config.base === ''
    ? path.posix.join(
      path.posix.relative(urlRelativePath, '').slice(0, -2),
      './',
    )
    : config.base
}
function joinUrlSegments(a: string, b: string): string {
  if (!a || !b) {
    return a || b || ''
  }
  if (a.endsWith('/')) {
    a = a.slice(0, Math.max(0, a.length - 1))
  }
  if (b[0] !== '/') {
    b = '/' + b
  }
  return a + b
}

function toAssetPathFromHtml(
  filename: string,
  htmlPath: string,
  config: ResolvedConfig,
): string {
  const relativeUrlPath = normalizePath(path.relative(config.root, htmlPath))
  const toRelative = (filePath: string, hostId: string) =>
    getBaseInHTML(relativeUrlPath, config) + filePath
  return toOutputFilePathInHtml({
    filename,
    type: 'asset',
    hostId: htmlPath,
    hostType: 'html',
    config,
    toRelative,
  })
}

const legacyEnvVarMarker = `__VITE_IS_LEGACY__`
const modernEnvVarMarker = `__VITE_IS_MODERN__`

// Legacy Oxc minification requires coordinated support
// between plugin-legacy and Vite core.
const legacyOxcMinificationSupportedVersion = '8.1.4'

function parseVersionCore(v: string): number[] {
  return v
    .split('-', 1)[0]
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0)
}

/** Minimal `>=` comparison for `major.minor.patch(-prerelease)?` version strings */
function isVersionGte(version: string, minVersion: string): boolean {
  const core = parseVersionCore(version)
  const minCore = parseVersionCore(minVersion)
  for (let i = 0; i < 3; i++) {
    if (core[i] !== minCore[i]) return core[i] > minCore[i]
  }
  // a prerelease (e.g. `8.1.2-beta.0`) ranks lower than the corresponding release (`8.1.2`)
  return !version.includes('-') || minVersion.includes('-')
}

const $require = createRequire(import.meta.url)

const nonLeadingHashInFileNameRE = /[^/]+\[hash(?::\d+)?\]/
const prefixedHashInFileNameRE = /\W?\[hash(?::\d+)?\]/
export const modulePreloadLinkRE
  = /<link(?![\w-])[^>]*?\srel=(['"])modulepreload\1[^>]*>/g

// browsers supporting ESM + dynamic import + import.meta + async generator
const modernTargetsEsbuild = [
  'es2020',
  'edge79',
  'firefox67',
  'chrome64',
  'safari12',
]
// same with above but by browserslist syntax
// es2020 = chrome 80+, safari 13.1+, firefox 72+, edge 80+
// https://github.com/evanw/esbuild/issues/121#issuecomment-646956379
const modernTargetsSwc
  = 'edge>=79, firefox>=67, chrome>=64, safari>=12, chromeAndroid>=64, iOS>=12'

// Include versions with prefixed syntax such as IE 10 flexbox.
const legacyCssFallbackTargets = [
  'chrome4',
  'edge12',
  'firefox3.6',
  'ie10',
  'ios8.1',
  'opera9',
  'safari3.1',
]

const outputOptionsForLegacyChunks
  = new WeakSet<Rollup.NormalizedOutputOptions>()

function resolveLegacyOutputMinify(
  minify: BuildOptions['minify'],
  explicitOxc: boolean | undefined,
  supportsOxc: boolean | undefined,
  target?: BuildOptions['target'],
): Rollup.OutputOptions['minify'] {
  const usesOxc = supportsOxc && explicitOxc && (minify === 'oxc' || minify === true)
  if (!usesOxc) return false
  if (target === undefined || target === false) return true
  return { compress: { target } }
}

function resolveLegacyBuildMinify(
  minify: BuildOptions['minify'],
  explicitOxc: boolean | undefined,
  supportsOxc: boolean | undefined,
): 'oxc' | 'swc' | false {
  const usesOxc = supportsOxc && explicitOxc && (minify === 'oxc' || minify === true)
  return usesOxc ? 'oxc' : (minify ? 'swc' : false)
}

function resolveJsMinifyOptions(options?: TerserOptions) {
  if (!options) return options
  // SWC does not support `maxWorkers`
  const { maxWorkers, ...minifyOptions } = options
  return minifyOptions as JsMinifyOptions
}

function viteLegacyPlugin(options: Options = {}): Plugin[] {
  let resolvedConfig: ResolvedConfig
  let targets: Options['targets']
  const modernTargets: Options['modernTargets']
    = options.modernTargets || modernTargetsSwc

  // Resolved in configResolved from the host's config (not this plugin's own
  // node_modules). Vite 8 (Rolldown) can't emit SystemJS, so the legacy pipeline
  // needs an ESM→SystemJS SWC pass there; Vite 7 (Rollup) emits SystemJS directly
  // (format: 'system') and skips that pass.
  let isRolldownBundler = false

  const resolveLegacyTargets = (root: string) =>
    options.targets
    || browserslistLoadConfig({ path: root })
    || 'last 2 versions and not dead, > 0.3%, Firefox ESR'

  const genLegacy = options.renderLegacyChunks !== false
  const genModern = options.renderModernChunks !== false
  if (!genLegacy && !genModern) {
    throw new Error(
      '`renderLegacyChunks` and `renderModernChunks` cannot be both false',
    )
  }

  const debugFlags = (process.env.DEBUG || '').split(',')
  const isDebug
    = debugFlags.includes('vite:*') || debugFlags.includes('vite:legacy')

  const assumptions = options.assumptions ?? {}

  const facadeToLegacyChunkMap = new Map()
  const facadeToLegacyImportMap = new Map<string | null, Rollup.OutputAsset>()
  const facadeToLegacyPolyfillMap = new Map()
  const facadeToModernPolyfillMap = new Map()
  const modernPolyfills = new Set<string>()
  const legacyPolyfills = new Set<string>()
  // When discovering polyfills in `renderChunk`, the hook may be non-deterministic, so we group the
  // modern and legacy polyfills in a sorted chunks map for each rendered outputs before merging them.
  const outputToChunkFileNameToPolyfills = new WeakMap<
    Rollup.NormalizedOutputOptions,
    Map<string, { modern: Set<string>, legacy: Set<string> }> | null
  >()

  if (Array.isArray(options.modernPolyfills) && genModern) {
    options.modernPolyfills.forEach((i) => {
      modernPolyfills.add(
        i.includes('/') ? `core-js/${i}` : `core-js/modules/${i}.js`,
      )
    })
  }
  if (Array.isArray(options.additionalModernPolyfills)) {
    options.additionalModernPolyfills.forEach((i) => {
      modernPolyfills.add(i)
    })
  }
  if (Array.isArray(options.polyfills)) {
    options.polyfills.forEach((i) => {
      if (i.startsWith(`regenerator`)) {
        legacyPolyfills.add(`regenerator-runtime/runtime.js`)
      } else {
        legacyPolyfills.add(
          i.includes('/') ? `core-js/${i}` : `core-js/modules/${i}.js`,
        )
      }
    })
  }
  if (Array.isArray(options.additionalLegacyPolyfills)) {
    options.additionalLegacyPolyfills.forEach((i) => {
      legacyPolyfills.add(i)
    })
  }

  let explicitOxcMinification = false
  let overriddenBuildTarget = false
  let overriddenBuildTargetOnlyModern = false
  let overriddenDefaultModernTargets = false
  const legacyConfigPlugin: Plugin = {
    name: 'vite:legacy-config',

    async config(config, env) {
      // Vite normalizes both true and an omitted minify option to 'oxc'.
      explicitOxcMinification = config.build?.minify === 'oxc'

      if (env.command === 'build' && !config.build?.ssr) {
        config.build ??= {}

        if (genLegacy) {
          // Vite's default target browsers are **not** the same.
          // See https://github.com/vitejs/vite/pull/10052#issuecomment-1242076461
          overriddenBuildTarget = config.build.target !== undefined
          overriddenDefaultModernTargets = options.modernTargets !== undefined
        } else {
          overriddenBuildTargetOnlyModern = config.build.target !== undefined
        }

        if (options.modernTargets) {
          // Package is ESM only
          const { default: browserslistToEsbuild }
            = await import('browserslist-to-esbuild')
          config.build.target = browserslistToEsbuild(options.modernTargets)
        } else {
          config.build.target = modernTargetsEsbuild
        }

        if (genLegacy) {
          // Apply the legacy browser targets to the CSS as it's shared by both builds.
          const legacyTargets = resolveLegacyTargets(
            path.resolve(config.root ?? ''),
          )
          const objectTargets
            = typeof legacyTargets === 'object' && !Array.isArray(legacyTargets)
          if (objectTargets) {
            this.warn(
              `vite-plugin-legacy-swc is using fallback CSS targets for object-form 'targets'. Pass a Browserslist string or array to the plugin's 'targets' option to choose legacy browsers.`,
            )
            config.build.cssTarget = legacyCssFallbackTargets
          } else {
            if (config.build.cssTarget !== undefined) {
              this.warn(
                `vite-plugin-legacy-swc overrode 'build.cssTarget'. Pass a Browserslist string or array to the plugin's 'targets' option to choose legacy browsers.`,
              )
            }
            const { default: browserslistToEsbuild }
              = await import('browserslist-to-esbuild')
            config.build.cssTarget = browserslistToEsbuild(legacyTargets)
          }
        }
      }

      return {
        define: {
          'import.meta.env.LEGACY':
            env.command === 'serve' || config.build?.ssr
              ? false
              : legacyEnvVarMarker,
        },
      }
    },
    configResolved(config) {
      if (overriddenBuildTarget) {
        config.logger.warn(
          colors.yellow(
            `vite-plugin-legacy-swc overrode 'build.target'. You should pass 'targets' as an option to this plugin with the list of legacy browsers to support instead.`,
          ),
        )
      }
      if (overriddenBuildTargetOnlyModern) {
        config.logger.warn(
          colors.yellow(
            `vite-plugin-legacy-swc overrode 'build.target'. You should pass 'modernTargets' as an option to this plugin with the list of browsers to support instead.`,
          ),
        )
      }
      if (overriddenDefaultModernTargets) {
        config.logger.warn(
          colors.yellow(
            `vite-plugin-legacy-swc 'modernTargets' option overrode the builtin targets of modern chunks. Some versions of browsers between legacy and modern may not be supported.`,
          ),
        )
      }
      if (config.isWorker) {
        config.logger.warn(
          colors.yellow(
            `vite-plugin-legacy-swc should not be passed to 'worker.plugins'. Pass to 'plugins' instead. Note that generating legacy chunks for workers are not supported by vite-plugin-legacy-swc.`,
          ),
        )
      }
    },
  }

  let supportsLegacyOxcMinification: boolean | undefined
  const legacyGenerateBundlePlugin: Plugin = {
    name: 'vite:legacy-generate-polyfill-chunk',
    apply: 'build',

    async generateBundle(opts, bundle) {
      if (resolvedConfig.build.ssr) {
        return
      }

      const chunkFileNameToPolyfills
        = outputToChunkFileNameToPolyfills.get(opts)
      if (!chunkFileNameToPolyfills) {
        throw new Error(
          'Internal vite-plugin-legacy-swc error: discovered polyfills should exist',
        )
      }

      if (!isLegacyBundle(bundle)) {
        // Merge discovered modern polyfills to `modernPolyfills`
        for (const { modern } of chunkFileNameToPolyfills.values()) {
          modern.forEach((p) => modernPolyfills.add(p))
        }
        if (!modernPolyfills.size) {
          return
        }
        if (isDebug) {
          console.log(
            `[vite-plugin-legacy-swc] modern polyfills:`,
            modernPolyfills,
          )
        }
        await buildPolyfillChunk({
          ctx: this,
          mode: resolvedConfig.mode,
          imports: modernPolyfills,
          bundle,
          facadeToChunkMap: facadeToModernPolyfillMap,
          buildOptions: resolvedConfig.build,
          format: 'es',
          rollupOutputOptions: opts,
          excludeSystemJS: true,
          prependModernChunkLegacyGuard: genLegacy,
          isRolldownBundler,
          explicitOxcMinification,
          supportsLegacyOxcMinification,
        })
        return
      }

      if (!genLegacy) {
        return
      }

      // Merge discovered legacy polyfills to `legacyPolyfills`
      for (const { legacy } of chunkFileNameToPolyfills.values()) {
        legacy.forEach((p) => legacyPolyfills.add(p))
      }

      // legacy bundle
      if (options.polyfills !== false) {
        // check if the target needs Promise polyfill because SystemJS relies on it
        // https://github.com/systemjs/systemjs#ie11-support
        await detectPolyfills(
          `Promise.resolve(); Promise.all();`,
          targets,
          assumptions,
          legacyPolyfills,
        )
      }

      if (legacyPolyfills.size || !options.externalSystemJS) {
        if (isDebug) {
          console.log(
            `[vite-plugin-legacy-swc] legacy polyfills:`,
            legacyPolyfills,
          )
        }

        await buildPolyfillChunk({
          ctx: this,
          mode: resolvedConfig.mode,
          imports: legacyPolyfills,
          bundle,
          facadeToChunkMap: facadeToLegacyPolyfillMap,
          // Legacy polyfill chunks may fallback to terser depending on
          // configured minifier support.
          buildOptions: resolvedConfig.build,
          format: 'iife',
          rollupOutputOptions: opts,
          excludeSystemJS: options.externalSystemJS,
          prependModernChunkLegacyGuard: false,
          isRolldownBundler,
          explicitOxcMinification,
          supportsLegacyOxcMinification,
          // Don't use newer syntax for legacy polyfill chunks
          overrideMinifyCompressTarget: 'es2015',
        })
      }
    },
  }

  const legacyPostPlugin: Plugin = {
    name: 'vite:legacy-post-process',
    enforce: 'post',
    apply: 'build',

    renderStart(opts) {
      // Empty the nested map for this output
      outputToChunkFileNameToPolyfills.set(opts, null)
    },

    configResolved(config) {
      if (config.build.lib) {
        throw new Error('vite-plugin-legacy-swc does not support library mode.')
      }
      resolvedConfig = config

      // `rolldownOptions` only exists on Vite 8's ResolvedBuildOptions. Checking
      // it via `in` reads the host's resolved config, so this works regardless of
      // which `vite` the plugin's own node_modules resolves to.
      isRolldownBundler = 'rolldownOptions' in config.build

      const viteVersion = isRolldownBundler ? this.meta.viteVersion : undefined
      supportsLegacyOxcMinification
        = Boolean(viteVersion && isVersionGte(viteVersion, legacyOxcMinificationSupportedVersion))

      if (!supportsLegacyOxcMinification && explicitOxcMinification) {
        config.logger.warn(
          colors.yellow(
            `'oxc' minifier is not supported for legacy chunks by Vite version ${viteVersion}. `
              + `Please upgrade to Vite version ${legacyOxcMinificationSupportedVersion} or later.`,
          ),
        )
      }

      if (isDebug) {
        console.log(`[vite-plugin-legacy-swc] modernTargets:`, modernTargets)
        console.log(
          `[vite-plugin-legacy-swc] bundler:`,
          isRolldownBundler ? 'rolldown' : 'rollup',
        )
      }

      if (!genLegacy || resolvedConfig.build.ssr) {
        return
      }

      targets = resolveLegacyTargets(config.root)
      if (isDebug) {
        console.log(`[vite-plugin-legacy-swc] targets:`, targets)
      }

      const getLegacyOutputFileName = (
        fileNames:
          | string
          | ((chunkInfo: Rollup.PreRenderedChunk) => string)
          | undefined,
        defaultFileName = '[name]-legacy-[hash].js',
      ): string | ((chunkInfo: Rollup.PreRenderedChunk) => string) => {
        if (!fileNames) {
          return path.posix.join(resolvedConfig.build.assetsDir, defaultFileName)
        }

        return (chunkInfo) => {
          let fileName
            = typeof fileNames === 'function' ? fileNames(chunkInfo) : fileNames

          if (fileName.includes('[name]')) {
            // [name]-[hash].[format] -> [name]-legacy-[hash].[format]
            fileName = fileName.replace('[name]', '[name]-legacy')
          } else if (nonLeadingHashInFileNameRE.test(fileName)) {
            // custom[hash].[format] -> [name]-legacy[hash].[format]
            // custom-[hash].[format] -> [name]-legacy-[hash].[format]
            // custom.[hash].[format] -> [name]-legacy.[hash].[format]
            // custom.[hash:10].[format] -> custom-legacy.[hash:10].[format]
            fileName = fileName.replace(prefixedHashInFileNameRE, '-legacy$&')
          } else {
            // entry.js -> entry-legacy.js
            // entry.min.js -> entry-legacy.min.js
            fileName = fileName.replace(/(.+?)\.(.+)/, '$1-legacy.$2')
          }

          return fileName
        }
      }

      const createLegacyOutput = (
        outputOptions: Rollup.OutputOptions = {},
      ): Rollup.OutputOptions => {
        return {
          ...outputOptions,
          // `format: 'system'` is valid on Rollup (Vite 7-) but not on Rolldown
          format: isRolldownBundler ? 'esm' : 'system' as never,
          entryFileNames: getLegacyOutputFileName(outputOptions.entryFileNames),
          chunkFileNames: getLegacyOutputFileName(outputOptions.chunkFileNames),
          ...(isRolldownBundler ? {
            // for Rolldown with Oxc minifier only
            minify: resolveLegacyOutputMinify(
              config.build.minify,
              explicitOxcMinification,
              supportsLegacyOxcMinification,
              // Don't use newer syntax for legacy chunks
              'es2015',
            ),
          } : undefined),
        }
      }

      if (isRolldownBundler) {
        const { rolldownOptions } = resolvedConfig.build
        const { output } = rolldownOptions
        if (Array.isArray(output)) {
          rolldownOptions.output = [
            ...output.map(createLegacyOutput),
            ...(genModern ? output : []),
          ]
        } else {
          rolldownOptions.output = [
            createLegacyOutput(output),
            ...(genModern ? [output ?? {}] : []),
          ]
        }

        // @ts-expect-error is readonly but should be injected here
        resolvedConfig.isOutputOptionsForLegacyChunks = (
          opts: Rollup.NormalizedOutputOptions,
        ): boolean => outputOptionsForLegacyChunks.has(opts)
      } else {
        const { rollupOptions } = resolvedConfig.build
        const { output } = rollupOptions
        if (Array.isArray(output)) {
          rollupOptions.output = [
            ...output.map(createLegacyOutput),
            ...(genModern ? output : []),
          ]
        } else {
          rollupOptions.output = [
            createLegacyOutput(output),
            ...(genModern ? [output ?? {}] : []),
          ]
        }
      }

      // Replace Terser only on the legacy outputs handled by SWC
      const minify = resolveLegacyBuildMinify(
        config.build.minify,
        explicitOxcMinification,
        supportsLegacyOxcMinification,
      )
      if (minify === 'swc') {
        const terser = config.plugins.find(plugin => plugin.name === 'vite:terser')
        if (terser && typeof terser.renderChunk === 'function') {
          const renderChunk = terser.renderChunk
          terser.renderChunk = function (...args) {
            if (outputOptionsForLegacyChunks.has(args[2])) return null
            return renderChunk.apply(this, args)
          }
        }
      }
    },

    async renderChunk(raw, chunk, opts, { chunks }) {
      if (resolvedConfig.build.ssr) {
        return null
      }

      // On first run, initialize the map with sorted chunk file names
      let chunkFileNameToPolyfills = outputToChunkFileNameToPolyfills.get(opts)
      if (!chunkFileNameToPolyfills) {
        chunkFileNameToPolyfills = new Map()
        for (const fileName of Object.keys(chunks)) {
          chunkFileNameToPolyfills.set(fileName, {
            modern: new Set(),
            legacy: new Set(),
          })
        }
        outputToChunkFileNameToPolyfills.set(opts, chunkFileNameToPolyfills)
      }
      const polyfillsDiscovered = chunkFileNameToPolyfills.get(chunk.fileName)
      if (!polyfillsDiscovered) {
        throw new Error(
          `Internal vite-plugin-legacy-swc error: discovered polyfills for ${chunk.fileName} should exist`,
        )
      }

      if (!isLegacyChunk(chunk)) {
        if (
          options.modernPolyfills
          && !Array.isArray(options.modernPolyfills)
          && genModern
        ) {
          // analyze and record modern polyfills
          await detectPolyfills(
            raw,
            modernTargets,
            assumptions,
            polyfillsDiscovered.modern,
          )
        }

        const ms = new MagicString(raw)

        if (genLegacy && chunk.isEntry) {
          // append this code to avoid modern chunks running on legacy targeted browsers
          ms.prepend(createModernChunkLegacyGuard(chunk.fileName))
        }

        if (raw.includes(legacyEnvVarMarker)) {
          const re = new RegExp(legacyEnvVarMarker, 'g')
          let match
          while ((match = re.exec(raw))) {
            ms.overwrite(
              match.index,
              match.index + legacyEnvVarMarker.length,
              `false`,
            )
          }
        }

        if (!ms.hasChanged()) {
          return null
        }

        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        const configBuildOptions = this.environment?.config.build ?? resolvedConfig.build
        if (configBuildOptions.sourcemap) {
          return {
            code: ms.toString(),
            map: ms.generateMap({ hires: 'boundary' }),
          }
        }
        return {
          code: ms.toString(),
        }
      }

      if (!genLegacy) {
        return null
      }

      outputOptionsForLegacyChunks.add(opts)
      if (!isRolldownBundler) {
        // @ts-expect-error avoid esbuild transform on legacy chunks since it produces
        // legacy-unsafe code - e.g. rewriting object properties into shorthands
        opts.__vite_skip_esbuild__ = true

        // @ts-expect-error force terser for legacy chunks. This only takes effect if
        // minification isn't disabled, because that leaves out the terser plugin
        // entirely.
        opts.__vite_force_terser__ = true

        // @ts-expect-error In the `generateBundle` hook,
        // we'll delete the assets from the legacy bundle to avoid emitting duplicate assets.
        // But that's still a waste of computing resource.
        // So we add this flag to avoid emitting the asset in the first place whenever possible.
        opts.__vite_skip_asset_emit__ = true
      }

      // avoid emitting assets for legacy bundle
      const needPolyfills
        = options.polyfills !== false && !Array.isArray(options.polyfills)

      // transform the legacy chunk with @swc/core
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      const configBuildOptions = this.environment?.config.build ?? resolvedConfig.build
      const sourceMaps = Boolean(configBuildOptions.sourcemap)
      const swc = await loadSwc()
      const minify = resolveLegacyBuildMinify(
        resolvedConfig.build.minify,
        explicitOxcMinification,
        supportsLegacyOxcMinification,
      )
      const transformResult = await swc.transform(raw, {
        swcrc: false,
        configFile: false,
        sourceMaps,
        env: createSwcEnvOptions(targets, { needPolyfills: false }),
        module: isRolldownBundler ? { type: 'systemjs' } : undefined,
        inputSourceMap: false,
        jsc: {
          assumptions,
          minify: minify === 'swc' ? {
            compress: {
              // Different defaults between terser and swc
              dead_code: true,
              keep_fargs: true,
              passes: 1,
            },
            mangle: true,
            safari10: true,
            ...resolveJsMinifyOptions(resolvedConfig.build.terserOptions),
          } : undefined,
          transform: {
            optimizer: {
              globals: {
                vars: { [legacyEnvVarMarker]: 'true', [modernEnvVarMarker]: 'false' },
              },
            },
          },
        },
      })
      // Scan after lowering to include dependencies introduced by SWC helpers.
      if (needPolyfills) {
        await detectPolyfills(
          transformResult.code,
          targets,
          assumptions,
          polyfillsDiscovered.legacy,
        )
      }
      // collect and remove polyfill imports, then wrap in IIFE
      const plugin = swc.plugins([
        recordAndRemovePolyfillSwcPlugin(polyfillsDiscovered.legacy),
        wrapIIFESwcPlugin(),
      ])
      const ast = await swc.parse(transformResult.code)
      const result = await swc.print(plugin(ast), {
        swcrc: false,
        configFile: false,
        sourceMaps,
        minify: minify === 'swc',
      })
      // Chain the maps explicitly because `swc.print` ignores `inputSourceMap`
      if (result.map && transformResult.map) {
        result.map = remapping([result.map, transformResult.map], () => null).toString()
      }
      return result
    },

    transformIndexHtml(html, { chunk, bundle }) {
      if (resolvedConfig.build.ssr) return
      if (!chunk) return
      if (chunk.fileName.includes('-legacy')) {
        // The legacy bundle is built first, and its index.html isn't actually emitted if
        // modern bundle will be generated. Here we simply record its corresponding legacy chunk.
        facadeToLegacyChunkMap.set(chunk.facadeModuleId, chunk.fileName)
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        const clientBuildOptions = resolvedConfig.environments?.client.build ?? resolvedConfig.build
        if (clientBuildOptions.chunkImportMap) {
          facadeToLegacyImportMap.set(
            chunk.facadeModuleId,
            bundle![getImportMapFilename(resolvedConfig)] as Rollup.OutputAsset,
          )
        }
        if (genModern) {
          return
        }
      }
      if (!genModern) {
        html = html
          .replace(/<script type="module".*?<\/script>/g, '')
          .replace(modulePreloadLinkRE, '')
      }

      const tags: HtmlTagDescriptor[] = []
      const htmlFilename = chunk.facadeModuleId?.replace(/\?.*$/, '')

      // 1. inject modern polyfills
      if (genModern) {
        const modernPolyfillFilename = facadeToModernPolyfillMap.get(
          chunk.facadeModuleId,
        )

        if (modernPolyfillFilename) {
          tags.push({
            tag: 'script',
            attrs: {
              type: 'module',
              crossorigin: true,
              src: toAssetPathFromHtml(
                modernPolyfillFilename,
                chunk.facadeModuleId!,
                resolvedConfig,
              ),
            },
          })
        } else if (modernPolyfills.size) {
          throw new Error(
            `No corresponding modern polyfill chunk found for ${htmlFilename}`,
          )
        }
      }

      if (!genLegacy) {
        return { html, tags }
      }

      // 2. inject importmaps
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      const clientBuildOptions = resolvedConfig.environments?.client.build ?? resolvedConfig.build
      if (clientBuildOptions.chunkImportMap) {
        const importMap = facadeToLegacyImportMap.get(chunk.facadeModuleId)!
        const decoder = new TextDecoder()
        tags.push({
          tag: 'script',
          attrs: { type: 'systemjs-importmap' },
          children: (typeof importMap.source === 'string'
            ? importMap.source
            : decoder.decode(importMap.source)
          ).replaceAll('<', '\\u003c'),
          injectTo: 'head',
        })
      }

      // 3. inject Safari 10 nomodule fix
      if (genModern) {
        tags.push({
          tag: 'script',
          attrs: { nomodule: genModern },
          children: safari10NoModuleFix,
          injectTo: 'body',
        })
      }

      // 4. inject legacy polyfills
      const legacyPolyfillFilename = facadeToLegacyPolyfillMap.get(
        chunk.facadeModuleId,
      )
      if (legacyPolyfillFilename) {
        tags.push({
          tag: 'script',
          attrs: {
            nomodule: genModern,
            crossorigin: true,
            id: legacyPolyfillId,
            src: toAssetPathFromHtml(
              legacyPolyfillFilename,
              chunk.facadeModuleId!,
              resolvedConfig,
            ),
          },
          injectTo: 'body',
        })
      } else if (legacyPolyfills.size) {
        throw new Error(
          `No corresponding legacy polyfill chunk found for ${htmlFilename}`,
        )
      }

      // 5. inject legacy entry
      const legacyEntryFilename = facadeToLegacyChunkMap.get(
        chunk.facadeModuleId,
      )
      if (legacyEntryFilename) {
        // `assets/foo.js` means importing "named register" in SystemJS
        tags.push({
          tag: 'script',
          attrs: {
            nomodule: genModern,
            crossorigin: true,
            // we set the entry path on the element as an attribute so that the
            // script content will stay consistent - which allows using a constant
            // hash value for CSP.
            id: legacyEntryId,
            'data-src': toAssetPathFromHtml(
              legacyEntryFilename,
              chunk.facadeModuleId!,
              resolvedConfig,
            ),
          },
          children: systemJSInlineCode,
          injectTo: 'body',
        })
      } else {
        throw new Error(
          `No corresponding legacy entry chunk found for ${htmlFilename}`,
        )
      }

      // 6. inject dynamic import fallback entry
      if (legacyPolyfillFilename && legacyEntryFilename && genModern) {
        tags.push({
          tag: 'script',
          attrs: { type: 'module' },
          children: detectModernBrowserCode,
          injectTo: 'head',
        })
        tags.push({
          tag: 'script',
          attrs: { type: 'module' },
          children: dynamicFallbackInlineCode,
          injectTo: 'head',
        })
      }

      return {
        html,
        tags,
      }
    },

    generateBundle(opts, bundle) {
      if (resolvedConfig.build.ssr) {
        return
      }

      if (isLegacyBundle(bundle) && genModern) {
        const importMapFilename = getImportMapFilename(resolvedConfig)
        // avoid emitting duplicate assets
        for (const name of Object.keys(bundle)) {
          if (
            bundle[name].type === 'asset'
            && !name.endsWith('.map')
            && !name.includes('-legacy') // legacy chunks
            && name !== importMapFilename // handled by import analysis build plugin
          ) {
            delete bundle[name]
          }
        }
      }
    },
  }

  return [legacyConfigPlugin, legacyGenerateBundlePlugin, legacyPostPlugin]
}

function getImportMapFilename(config: ResolvedConfig): string {
  const chunkImportMap
    = 'rolldownOptions' in config.build
      ? config.build.rolldownOptions.experimental?.chunkImportMap
      : undefined
  if (typeof chunkImportMap === 'object' && chunkImportMap.fileName) {
    return chunkImportMap.fileName
  }
  return 'importmap.json'
}

export async function detectPolyfills(
  code: string,
  targets: any,
  assumptions: Record<string, boolean>,
  list: Set<string>,
): Promise<void> {
  const swc = await loadSwc()
  const result = await swc.transform(code, {
    swcrc: false,
    configFile: false,
    env: createSwcEnvOptions(targets, {}),
    jsc: {
      assumptions,
    },
  })
  const ast = await swc.parse(result.code)
  for (const node of ast.body) {
    if (node.type === 'ImportDeclaration') {
      const source = node.source.value
      if (
        source.startsWith('core-js/')
        || source.startsWith('regenerator-runtime/')
      ) {
        list.add(source)
      }
    }
  }
}

function createSwcEnvOptions(
  targets: any,
  { needPolyfills = true }: { needPolyfills?: boolean },
): EnvConfig {
  return {
    targets,
    bugfixes: true,
    loose: false,
    mode: needPolyfills ? 'usage' : undefined,
    coreJs: needPolyfills
      ? $require('core-js/package.json').version
      : undefined,
    shippedProposals: true,
    // These obsolete proposal modules forcefully replace the standard Set
    // methods. Keep SWC's corresponding stable es.set.*.v2 polyfills instead.
    exclude: [
      'esnext.set.difference',
      'esnext.set.intersection',
      'esnext.set.is-disjoint-from',
      'esnext.set.is-subset-of',
      'esnext.set.is-superset-of',
      'esnext.set.symmetric-difference',
      'esnext.set.union',
    ],
  }
}

function minifyPlugin(minifyOptions: JsMinifyOptions): Plugin {
  const sourceMaps = Boolean(minifyOptions.sourceMap)
  return {
    name: 'vite:legacy-swc-polyfill-transform',
    async renderChunk(code) {
      const swc = await loadSwc()
      // Let the bundler hash the final code and chain its sourcemap.
      return swc.transform(code, {
        swcrc: false,
        configFile: false,
        sourceMaps,
        inputSourceMap: false,
        minify: true,
        jsc: {
          target: 'esnext',
          minify: minifyOptions,
        },
      })
    },
  }
}

const polyfillId = '\0vite/legacy-polyfills'

async function buildPolyfillChunk({
  ctx,
  mode,
  imports,
  bundle,
  facadeToChunkMap,
  buildOptions,
  format,
  rollupOutputOptions,
  excludeSystemJS,
  prependModernChunkLegacyGuard,
  isRolldownBundler,
  explicitOxcMinification,
  supportsLegacyOxcMinification,
  overrideMinifyCompressTarget,
}: {
  ctx: Rollup.PluginContext,
  mode: string,
  imports: Set<string>,
  bundle: Rollup.OutputBundle,
  facadeToChunkMap: Map<string, string>,
  buildOptions: BuildOptions,
  format: 'iife' | 'es',
  rollupOutputOptions: Rollup.NormalizedOutputOptions,
  excludeSystemJS?: boolean,
  prependModernChunkLegacyGuard?: boolean,
  isRolldownBundler?: boolean,
  explicitOxcMinification?: boolean,
  supportsLegacyOxcMinification?: boolean,
  overrideMinifyCompressTarget?: BuildOptions['target'],
}) {
  const { assetsDir, sourcemap, target, terserOptions } = buildOptions
  const minifyCompressTarget = overrideMinifyCompressTarget ?? target
  const minify = resolveLegacyBuildMinify(
    buildOptions.minify,
    explicitOxcMinification,
    supportsLegacyOxcMinification,
  )
  const minifyOptions: JsMinifyOptions = {
    compress: {
      // Different defaults between terser and swc
      dead_code: true,
      keep_fargs: true,
      passes: 1,
    },
    mangle: true,
    safari10: true,
    ...resolveJsMinifyOptions(terserOptions),
    sourceMap: Boolean(sourcemap),
  }
  const res = await build({
    mode,
    // so that everything is resolved from here
    root: path.dirname(fileURLToPath(import.meta.url)),
    configFile: false,
    logLevel: 'error',
    plugins: [
      polyfillsPlugin(imports, excludeSystemJS),
      prependModernChunkLegacyGuard && prependModernChunkLegacyGuardPlugin(),
      minify === 'swc' && minifyPlugin(minifyOptions),
    ],
    build: {
      write: false,
      minify: minify === 'swc' ? false : minify,
      assetsDir,
      sourcemap,
      [isRolldownBundler ? 'rolldownOptions' : 'rollupOptions']: {
        input: {
          polyfills: polyfillId,
        },
        output: {
          format,
          hashCharacters: rollupOutputOptions.hashCharacters,
          entryFileNames: rollupOutputOptions.entryFileNames,
          sourcemapBaseUrl: rollupOutputOptions.sourcemapBaseUrl,
          ...(isRolldownBundler ? {
            // for Rolldown with Oxc minifier only
            minify: resolveLegacyOutputMinify(
              buildOptions.minify,
              explicitOxcMinification,
              supportsLegacyOxcMinification,
              minifyCompressTarget,
            ),
          } : undefined),
        },
      } satisfies BuildOptions['rolldownOptions'],
    },
    // Don't run esbuild for transpilation or minification
    // because we don't want to transpile code.
    esbuild: false,
    optimizeDeps: {
      esbuildOptions: {
        // If a value above 'es5' is set, esbuild injects helper functions which uses es2015 features.
        // This limits the input code not to include es2015+ codes.
        // But core-js is the only dependency which includes commonjs code
        // and core-js doesn't include es2015+ codes.
        target: 'es5',
      },
    },
  })
  const rollupOutput = Array.isArray(res) ? res[0] : res
  if (!('output' in rollupOutput)) return
  const polyfillChunk = rollupOutput.output.find(
    (chunk) => chunk.type === 'chunk' && chunk.isEntry,
  ) as Rollup.OutputChunk

  // associate the polyfill chunk to every entry chunk so that we can retrieve
  // the polyfill filename in index html transform
  for (const key of Object.keys(bundle)) {
    const chunk = bundle[key]
    if (chunk.type === 'chunk' && chunk.facadeModuleId) {
      facadeToChunkMap.set(chunk.facadeModuleId, polyfillChunk.fileName)
    }
  }

  // add the chunk to the bundle
  ctx.emitFile({
    type: 'prebuilt-chunk',
    name: polyfillChunk.name,
    fileName: polyfillChunk.fileName,
    code: polyfillChunk.code,
    facadeModuleId: polyfillChunk.facadeModuleId ?? undefined,
    isEntry: polyfillChunk.isEntry,
    isDynamicEntry: polyfillChunk.isDynamicEntry,
    exports: [],
    map: polyfillChunk.map ?? undefined,
    sourcemapFileName: polyfillChunk.sourcemapFileName ?? undefined,
  })
  if (polyfillChunk.sourcemapFileName) {
    const polyfillChunkMapAsset = rollupOutput.output.find(
      (chunk) =>
        chunk.type === 'asset'
        && chunk.fileName === polyfillChunk.sourcemapFileName,
    ) as Rollup.OutputAsset | undefined
    if (polyfillChunkMapAsset) {
      ctx.emitFile({
        type: 'asset',
        fileName: polyfillChunkMapAsset.fileName,
        source: polyfillChunkMapAsset.source,
      })
    }
  }
}

function polyfillsPlugin(
  imports: Set<string>,
  excludeSystemJS?: boolean,
): Plugin {
  return {
    name: 'vite:legacy-polyfills',
    resolveId(id) {
      if (id === polyfillId) {
        return id
      }
    },
    load(id) {
      if (id === polyfillId) {
        return (
          [...imports].map((i) => `import ${JSON.stringify(i)};`).join('')
          + (excludeSystemJS ? '' : `import "systemjs/dist/s.min.js";`)
        )
      }
    },
  }
}

function prependModernChunkLegacyGuardPlugin(): Plugin {
  let sourceMapEnabled!: boolean
  return {
    name: 'vite:legacy-prepend-modern-chunk-legacy-guard',
    configResolved(config) {
      sourceMapEnabled = Boolean(config.build.sourcemap)
    },
    renderChunk(code, chunk) {
      const modernChunkLegacyGuard = createModernChunkLegacyGuard(
        chunk.fileName,
      )
      if (!sourceMapEnabled) {
        return modernChunkLegacyGuard + code
      }

      const ms = new MagicString(code)
      ms.prepend(modernChunkLegacyGuard)
      return {
        code: ms.toString(),
        map: ms.generateMap({ hires: 'boundary' }),
      }
    },
  }
}

function isLegacyChunk(chunk: Rollup.RenderedChunk) {
  return chunk.fileName.includes('-legacy')
}

function isLegacyBundle(bundle: Rollup.OutputBundle) {
  const entryChunk = Object.values(bundle).find(
    (output) => output.type === 'chunk' && output.isEntry,
  )

  return Boolean(entryChunk?.fileName.includes('-legacy'))
}

function recordAndRemovePolyfillSwcPlugin(
  polyfills: Set<string>,
): SwcPlugin {
  return program => {
    program.body = program.body.filter((node) => {
      if (node.type === 'ImportDeclaration') {
        polyfills.add(node.source.value)
        return false
      }

      if (node.type === 'VariableDeclaration') {
        node.declarations = node.declarations.filter((declaration) => {
          if (
            declaration.init?.type === 'CallExpression'
            && declaration.init.callee.type === 'Identifier'
            && declaration.init.callee.value === 'require'
            && declaration.init.arguments[0].expression.type === 'StringLiteral'
          ) {
            polyfills.add(declaration.init.arguments[0].expression.value)
            return false
          }

          return true
        })

        if (node.declarations.length === 0) {
          return false
        }
      }

      return true
    })
    return program
  }
}

function wrapIIFESwcPlugin(): SwcPlugin {
  // `ctxt` on nodes will be validated by @swc/core@>=1.7.0
  return program => {
    program.body = [
      {
        type: 'ExpressionStatement',
        span: { start: 0, end: 0, ctxt: 0 },
        ['ctxt' as never]: 0,
        expression: {
          type: 'CallExpression',
          span: { start: 0, end: 0, ctxt: 0 },
          ['ctxt' as never]: 0,
          callee: {
            type: 'ParenthesisExpression',
            span: { start: 0, end: 0, ctxt: 0 },
            ['ctxt' as never]: 0,
            expression: {
              type: 'FunctionExpression',
              params: [],
              decorators: [],
              span: { start: 0, end: 0, ctxt: 0 },
              ['ctxt' as never]: 0,
              body: {
                type: 'BlockStatement',
                span: { start: 0, end: 0, ctxt: 0 },
                ['ctxt' as never]: 0,
                stmts: program.body as Statement[],
              },
              generator: false,
              async: false,
            },
          },
          arguments: [],
        },
      },
    ]
    return program
  }
}

export const cspHashes: string[] = [
  safari10NoModuleFix,
  systemJSInlineCode,
  detectModernBrowserCode,
  dynamicFallbackInlineCode,
].map((i) => crypto.hash('sha256', i, 'base64'))

export type { Options }

export default viteLegacyPlugin

// Compat for require
function viteLegacyPluginCjs(this: unknown, options: Options): Plugin[] {
  return viteLegacyPlugin.call(this, options)
}
Object.assign(viteLegacyPluginCjs, {
  cspHashes,
  default: viteLegacyPluginCjs,
  detectPolyfills,
})

export { viteLegacyPluginCjs as 'module.exports' }
