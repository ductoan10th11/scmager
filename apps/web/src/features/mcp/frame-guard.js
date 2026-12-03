// The consent page must never render inside a frame (AD-58, clickjacking).
// A cross-origin parent makes `window.top` access throw: treat that as framed.
export const isFramed = (win = window) => {
  try {
    return win.top !== win.self
  } catch {
    return true
  }
}
