const worker = new Worker(new URL('./worker.js', import.meta.url))
// eslint-disable-next-line unicorn/prefer-add-event-listener
worker.onmessage = ({ data }) => {
  window.foo = data
}
// eslint-disable-next-line unicorn/require-post-message-target-origin -- Worker messages have no target origin.
worker.postMessage(21)
