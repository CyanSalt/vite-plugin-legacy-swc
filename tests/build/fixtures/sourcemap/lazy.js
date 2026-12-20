export function foo(values) {
  return [...values].flatMap(value => value?.items ?? [])
}
