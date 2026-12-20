// eslint-disable-next-line unicorn/prefer-add-event-listener
self.onmessage = ({ data }) => {
  // eslint-disable-next-line unicorn/require-post-message-target-origin -- Worker messages have no target origin.
  self.postMessage(data * 2)
}
