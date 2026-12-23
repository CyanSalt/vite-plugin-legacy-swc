import type { SpawnOptions } from 'node:child_process'
import { copyFile, glob, mkdtempDisposable, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import byteSize from 'byte-size'
import { table } from 'table'
import { x } from 'tinyexec'

const RUNS = 3

interface TimingStats {
  real: number,
  user: number,
  sys: number,
}

function exec(command: string, args: string[], options?: SpawnOptions) {
  return x(command, args, {
    throwOnError: true,
    nodeOptions: options,
  })
}

function gitClone(source: string, target: string, { revision, depth }: {
  revision?: string,
  depth?: number,
} = {}) {
  return exec('git', [
    'clone',
    '--quiet',
    ...(Number.isInteger(depth) ? [`--depth=${depth}`] : []),
    ...(revision ? [`--revision=${revision}`] : []),
    source,
    target,
  ])
}

async function addPnpmOverrides(overrides: Record<string, string>, options?: SpawnOptions) {
  const { stdout } = await exec('pnpm', [
    'config',
    'get',
    '--location=project',
    '--json',
    'overrides',
  ], options)
  await exec('pnpm', [
    'config',
    'set',
    '--location=project',
    '--json',
    'overrides',
    JSON.stringify({
      ...JSON.parse(stdout),
      ...overrides,
    }),
  ], options)
}

function addPnpmDevDependencies(dependencies: string[], {
  filter,
  allowBuilds,
}: {
  filter?: string,
  allowBuilds?: string[],
} = {}, options?: SpawnOptions) {
  return exec('pnpm', [
    ...(filter ? ['--filter', filter] : []),
    'add',
    '--save-dev',
    '--lockfile-only',
    '--config.minimum-release-age=0',
    ...(allowBuilds?.length ? [`--allow-build=${allowBuilds.join(',')}`] : []),
    ...dependencies,
  ], {
    ...options,
    env: {
      ...options?.env,
      CI: 'true',
      HUSKY: '0',
    },
  })
}

function installPnpmDependencies(options?: SpawnOptions) {
  return exec('pnpm', [
    'install',
    '--frozen-lockfile',
    '--config.minimum-release-age=0',
  ], {
    ...options,
    env: {
      ...options?.env,
      CI: 'true',
      HUSKY: '0',
    },
  })
}

async function time(command: string, args: string[], options?: SpawnOptions) {
  const { stderr } = await exec('time', ['-p', command, ...args], {
    ...options,
    env: {
      ...options?.env,
      LC_ALL: 'C',
    },
  })
  return Object.fromEntries(
    stderr.trim().split('\n').slice(-3).map(line => {
      const [key, seconds] = line.trim().split(/\s+/)
      return [key, Number(seconds)] as const
    }),
  ) as unknown as TimingStats
}

interface ChunkSizeStats {
  legacy: number,
  modern: number,
}

async function measureChunkSize(outDir: string): Promise<ChunkSizeStats> {
  let legacy = 0
  let modern = 0
  for await (const file of glob('**/*.js', { cwd: outDir })) {
    const { size } = await stat(join(outDir, file))
    if (/-legacy-[\w-]{8}\.js$/.test(file)) {
      legacy += size
    } else {
      modern += size
    }
  }
  return { legacy, modern }
}

function median(values: number[]) {
  const sorted = values.toSorted((a, b) => a - b)
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
}

await using temporaryDir = await mkdtempDisposable(join(tmpdir(), 'excalidraw-benchmark-'))
const root = temporaryDir.path
const workspacePath = './excalidraw-app'

console.error(`Cloning excalidraw/excalidraw`)
await gitClone('https://github.com/excalidraw/excalidraw.git', root, {
  revision: '9743fa54f920249a594305c9306e8204b6dbeaf7',
})

console.error(`Installing dependencies`)
// Pin both plugins to the same core-js without changing the app's other dependencies
const corejs = await import('core-js/package.json', { with: { type: 'json' } })
await addPnpmOverrides({
  '@vitejs/plugin-legacy>core-js': corejs.version,
  'vite-plugin-legacy-swc>core-js': corejs.version,
}, { cwd: root })

await addPnpmDevDependencies([
  '@vitejs/plugin-legacy@5.4.3',
  'terser@5.39.0',
  new URL('../../', import.meta.url).href,
], {
  filter: workspacePath,
  allowBuilds: ['@swc/core'],
}, {
  cwd: root,
})

await installPnpmDependencies({
  cwd: root,
})

const workspace = join(root, workspacePath)
const buildScript = join(workspace, '.benchmark-build.mts')
await copyFile(join(import.meta.dirname, 'build.ts'), buildScript)

interface Sample {
  timing: TimingStats,
  chunks: ChunkSizeStats,
}

const samples = {
  baseline: [] as Sample[],
  legacy: [] as Sample[],
  'legacy-swc': [] as Sample[],
}
const entries = Object.entries(samples)
for (let round = 0; round < RUNS; round += 1) {
  for (let offset = 0; offset < entries.length; offset += 1) {
    const index = (round + offset) % entries.length
    const [key, results] = entries[index]
    console.error(`[${round + 1}/${RUNS}] Building ${key}`)
    const timing = await time(process.execPath, [
      '--import',
      import.meta.resolve('tsx'),
      buildScript,
    ], {
      cwd: workspace,
      env: {
        LEGACY_BENCH_MODE: key,
      },
    })
    const chunks = await measureChunkSize(join(workspace, 'build'))
    results.push({ timing, chunks })
  }
}

const percentFormat = new Intl.NumberFormat('en', {
  style: 'percent',
  maximumFractionDigits: 2,
})
const secondsFormat = new Intl.NumberFormat('en', {
  style: 'unit',
  unit: 'second',
  unitDisplay: 'narrow',
})

function getFormatter(format?: 'bytes' | 'seconds'): (value: number) => string {
  switch (format) {
    case 'bytes':
      return value => byteSize(value).toString()
    case 'seconds':
      return value => secondsFormat.format(value)
    default:
      return value => String(value)
  }
}

function getData(getter: (sample: Sample) => number, { format, basis }: {
  format?: 'bytes' | 'seconds',
  basis?: 'total' | 'overhead',
} = {}) {
  const baseline = median(samples.baseline.map(getter))
  const legacy = median(samples.legacy.map(getter))
  const legacySwc = median(samples['legacy-swc'].map(getter))
  const formatter = getFormatter(format)
  const ratio = basis === 'overhead'
    ? ((legacySwc - baseline) / (legacy - baseline))
    : (legacySwc / legacy)
  return {
    baseline: formatter(baseline),
    legacy: formatter(legacy),
    'legacy-swc': formatter(legacySwc),
    change: isFinite(ratio) ? percentFormat.format(ratio - 1) : '-',
  }
}

const cpuTime = getData(sample => sample.timing.user + sample.timing.sys, { format: 'seconds' })
const jsAssetSize = getData(sample => sample.chunks.legacy + sample.chunks.modern, {
  format: 'bytes',
  basis: 'overhead',
})
const jsAssetSizeWithoutLegacyChunks = getData(sample => sample.chunks.modern, {
  format: 'bytes',
  basis: 'overhead',
})

console.log(table([
  ['', 'Without legacy browsers support', 'With `@vitejs/plugin-legacy`', 'With `vite-plugin-legacy-swc`', 'Change'],
  ['CPU Time', cpuTime.baseline, cpuTime.legacy, cpuTime['legacy-swc'], cpuTime.change],
  ['JS Asset Size', jsAssetSize.baseline, jsAssetSize.legacy, jsAssetSize['legacy-swc'], jsAssetSize.change],
  ['JS Asset Size Without Legacy Chunks', jsAssetSizeWithoutLegacyChunks.baseline, jsAssetSizeWithoutLegacyChunks.legacy, jsAssetSizeWithoutLegacyChunks['legacy-swc'], jsAssetSizeWithoutLegacyChunks.change],
]))
