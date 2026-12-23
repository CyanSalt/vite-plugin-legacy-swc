import type { SpawnOptions } from 'node:child_process'
import { x } from 'tinyexec'

export function exec(command: string, args: string[], options?: SpawnOptions) {
  return x(command, args, {
    throwOnError: true,
    nodeOptions: options,
  })
}

export interface TimeResult {
  real: number,
  user: number,
  sys: number,
}

export async function time(command: string, args: string[], options?: SpawnOptions) {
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
  ) as unknown as TimeResult
}

export function gitClone(source: string, target: string, { revision, depth }: {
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

export async function addPnpmOverrides(overrides: Record<string, string>, options?: SpawnOptions) {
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
