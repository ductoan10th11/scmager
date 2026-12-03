// Top-level navigation to the server-built `redirectTo` (kept separate so tests can observe it).
export const navigateTo = (url) => {
  window.location.assign(url)
}
