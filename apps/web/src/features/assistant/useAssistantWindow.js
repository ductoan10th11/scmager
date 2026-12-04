import { onBeforeUnmount, onMounted, reactive } from 'vue'

// The assistant window: a floating window that grows out of the button that
// opened it, can be dragged by its header like a desktop window, remembers
// where it was left (localStorage) and shrinks back into the nav button.

export const WINDOW_STORAGE_KEY = 'ework.assistant.window.v1'
export const TRIGGER_ATTRIBUTE = 'data-assistant-trigger'

// Default size, and the limits the edges can be dragged to (never past the screen).
const DEFAULT_WIDTH = 600
const DEFAULT_HEIGHT = 720
export const MIN_WIDTH = 360
export const MIN_HEIGHT = 420
export const MAX_WIDTH = 960
export const MAX_HEIGHT = 1000
const MARGIN = 12

const viewport = () => ({
  width: window.innerWidth || document.documentElement.clientWidth || 1024,
  height: window.innerHeight || document.documentElement.clientHeight || 768,
})

const clamp = (value, min, max) => Math.min(Math.max(value, min), max)

/** Width and height limits on this screen: the min gives way only to a screen smaller than it. */
const sizeLimits = () => {
  const { width, height } = viewport()
  const roomWidth = Math.max(width - MARGIN * 2, 200)
  const roomHeight = Math.max(height - MARGIN * 2, 240)
  return {
    minWidth: Math.min(MIN_WIDTH, roomWidth),
    maxWidth: Math.min(MAX_WIDTH, roomWidth),
    minHeight: Math.min(MIN_HEIGHT, roomHeight),
    maxHeight: Math.min(MAX_HEIGHT, roomHeight),
  }
}

export const clampSize = ({ width, height }) => {
  const limits = sizeLimits()
  return {
    width: Math.round(clamp(width, limits.minWidth, limits.maxWidth)),
    height: Math.round(clamp(height, limits.minHeight, limits.maxHeight)),
  }
}

export const windowSize = () => clampSize({ width: DEFAULT_WIDTH, height: DEFAULT_HEIGHT })

/** Keeps the whole window on screen. */
export const clampPosition = ({ x, y }, size = windowSize()) => {
  const { width, height } = viewport()
  return {
    x: Math.round(Math.min(Math.max(x, MARGIN), Math.max(width - size.width - MARGIN, MARGIN))),
    y: Math.round(Math.min(Math.max(y, MARGIN), Math.max(height - size.height - MARGIN, MARGIN))),
  }
}

const centered = (size) => {
  const { width, height } = viewport()
  return { x: (width - size.width) / 2, y: (height - size.height) / 2 }
}

/** `{x, y}` and, once resized, `{width, height}` too. */
export const readSavedWindow = () => {
  try {
    const saved = JSON.parse(window.localStorage.getItem(WINDOW_STORAGE_KEY) ?? 'null')
    if (!Number.isFinite(saved?.x) || !Number.isFinite(saved?.y)) return null
    const sized = Number.isFinite(saved.width) && Number.isFinite(saved.height)
    return { x: saved.x, y: saved.y, ...(sized ? { width: saved.width, height: saved.height } : {}) }
  } catch {
    return null
  }
}

const saveWindow = (position) => {
  try {
    window.localStorage.setItem(WINDOW_STORAGE_KEY, JSON.stringify(position))
  } catch {
    // Private mode or full storage: the window still works, it just forgets.
  }
}

const visibleRect = (element) => {
  if (!element) return null
  const rect = element.getBoundingClientRect()
  return rect.width > 0 && rect.height > 0 ? rect : null
}

/** The nav button that is on screen (desktop sidebar or mobile bottom bar). */
const navButton = () => {
  for (const element of document.querySelectorAll('[data-testid="assistant-nav-button"]')) {
    if (visibleRect(element)) return element
  }
  return null
}

const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true

// The button itself grows into the window. The window (its content hidden at
// first) is scaled from the button's exact box to its own, while a copy of the
// button rides on top and fades out; the content fades in once the window is
// nearly full size. Closing runs it backwards. Only transform and opacity move,
// so the compositor runs it and page work cannot make it stutter.
// Ease-in-out: slow at both ends, fast in the middle.
const ENTER = { duration: 300, easing: 'cubic-bezier(0.65, 0, 0.35, 1)' }
const LEAVE = { duration: 260, easing: 'cubic-bezier(0.65, 0, 0.35, 1)' }

/** Transform that lays a box of `geometry` exactly over `rect`. */
const atButton = (rect, geometry) => {
  const dx = rect.left + rect.width / 2 - (geometry.x + geometry.width / 2)
  const dy = rect.top + rect.height / 2 - (geometry.y + geometry.height / 2)
  return `translate3d(${dx}px, ${dy}px, 0) scale(${rect.width / geometry.width}, ${rect.height / geometry.height})`
}
const AT_WINDOW = 'translate3d(0px, 0px, 0) scale(1, 1)'

/** A copy of the button, laid over the window's top-left corner while it morphs. */
const buttonFace = (button, rect) => {
  const face = button.cloneNode(true)
  face.removeAttribute('data-testid')
  face.removeAttribute('data-assistant-trigger')
  face.removeAttribute('id')
  face.setAttribute('aria-hidden', 'true')
  face.tabIndex = -1
  Object.assign(face.style, {
    position: 'fixed',
    left: `${rect.left}px`,
    top: `${rect.top}px`,
    width: `${rect.width}px`,
    height: `${rect.height}px`,
    margin: '0',
    visibility: 'visible',
    pointerEvents: 'none',
    zIndex: '81',
    // The button exactly as it looks (no background of its own).
    backgroundColor: 'transparent',
    boxSizing: 'border-box',
  })
  return face
}

export function useAssistantWindow({ isOpen, onOutside, getOrigin }) {
  const geometry = reactive({ x: 0, y: 0, ...windowSize() })
  let windowElement = null
  let drag = null
  let resize = null

  const save = () => saveWindow({ x: geometry.x, y: geometry.y, width: geometry.width, height: geometry.height })

  /** Size and place for an opening: as it was left, else the default size in the middle of the screen. */
  const place = () => {
    const saved = readSavedWindow()
    Object.assign(geometry, saved?.width ? clampSize(saved) : windowSize())
    Object.assign(geometry, clampPosition(saved ?? centered(geometry), geometry))
  }

  const setElement = (element) => {
    windowElement = element
  }

  // --- Drag by the header -------------------------------------------------

  const onDragStart = (event) => {
    if (event.button !== undefined && event.button !== 0) return
    // Buttons in the header keep their own clicks.
    if (event.target?.closest?.('button, a, input, textarea, select')) return
    drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: geometry.x, y: geometry.y }
    event.currentTarget?.setPointerCapture?.(event.pointerId)
    event.preventDefault()
  }

  const onDragMove = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    Object.assign(geometry, clampPosition({ x: drag.x + event.clientX - drag.startX, y: drag.y + event.clientY - drag.startY }, geometry))
  }

  const onDragEnd = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    event.currentTarget?.releasePointerCapture?.(event.pointerId)
    const moved = geometry.x !== drag.x || geometry.y !== drag.y
    drag = null
    if (moved) save()
  }

  // --- Resize by the left, right and bottom edges and the bottom corners ----

  /** `edge`: 'left' | 'right' | 'bottom' | 'bottom-left' | 'bottom-right'. */
  const onResizeStart = (edge, event) => {
    if (event.button !== undefined && event.button !== 0) return
    resize = {
      edge,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      x: geometry.x,
      y: geometry.y,
      width: geometry.width,
      height: geometry.height,
    }
    event.currentTarget?.setPointerCapture?.(event.pointerId)
    event.preventDefault()
    event.stopPropagation()
  }

  const onResizeMove = (event) => {
    if (!resize || event.pointerId !== resize.pointerId) return
    const { width: screenWidth, height: screenHeight } = viewport()
    const limits = sizeLimits()
    const dx = event.clientX - resize.startX
    const dy = event.clientY - resize.startY
    const next = { x: resize.x, y: resize.y, width: resize.width, height: resize.height }
    if (resize.edge.includes('right')) {
      // Never past the right side of the screen.
      next.width = clamp(resize.width + dx, limits.minWidth, Math.min(limits.maxWidth, screenWidth - MARGIN - resize.x))
    }
    if (resize.edge.includes('left')) {
      // The right side stays put; never past the left side of the screen.
      const right = resize.x + resize.width
      next.width = clamp(resize.width - dx, limits.minWidth, Math.min(limits.maxWidth, right - MARGIN))
      next.x = right - next.width
    }
    if (resize.edge.includes('bottom')) {
      next.height = clamp(resize.height + dy, limits.minHeight, Math.min(limits.maxHeight, screenHeight - MARGIN - resize.y))
    }
    Object.assign(geometry, {
      x: Math.round(next.x),
      y: Math.round(next.y),
      width: Math.round(next.width),
      height: Math.round(next.height),
    })
  }

  const onResizeEnd = (event) => {
    if (!resize || event.pointerId !== resize.pointerId) return
    event.currentTarget?.releasePointerCapture?.(event.pointerId)
    const changed = geometry.width !== resize.width || geometry.height !== resize.height
    resize = null
    if (changed) save()
  }

  // --- Grow out of / shrink into the button --------------------------------

  let hiddenButton = null
  let face = null
  const hideButton = (element) => {
    showButton()
    if (!element) return
    hiddenButton = element
    element.style.visibility = 'hidden'
  }
  function showButton() {
    if (hiddenButton) hiddenButton.style.visibility = ''
    hiddenButton = null
  }
  const removeFace = () => {
    face?.remove()
    face = null
  }

  function canAnimate(element) {
    return typeof element?.animate === 'function' && !reducedMotion()
  }

  // While the window moves, backdrop blurs on the page (frosted buttons, cards)
  // are switched off: each one is recomputed on every frame something moves
  // over it, which is what made the animation stutter (measured: 5-6 dropped
  // frames per opening with them, none without). They sit on near-flat
  // backgrounds, so the half second without blur does not show.
  const ANIMATING_CLASS = 'assistant-animating'
  let running = 0
  const startAnimating = () => {
    running += 1
    document.documentElement.classList.add(ANIMATING_CLASS)
  }
  const stopAnimating = () => {
    running = Math.max(running - 1, 0)
    if (!running) document.documentElement.classList.remove(ANIMATING_CLASS)
  }

  /** Calls `done` once, when the animation ends or is cut short. */
  const onEnd = (animation, done) => {
    let called = false
    const finish = () => {
      if (called) return
      called = true
      done()
    }
    animation.onfinish = finish
    animation.oncancel = finish
  }

  const cancelAll = (element) => {
    for (const animation of element.getAnimations?.({ subtree: true }) ?? []) animation.cancel()
  }

  // A run cut short by a newer one (open then close quickly, or a second hook
  // call) still ends its own hook, but must not clean up what the newer run built.
  let generation = 0

  /**
   * Morphs between the button (`rect`, drawn by `button`'s copy) and the window.
   * `opening` true: button → window.
   */
  const morph = (element, button, rect, opening, done) => {
    const run = ++generation
    cancelAll(element)
    removeFace()
    const ownFace = buttonFace(button, rect)
    face = ownFace
    document.body.append(ownFace)
    const timing = opening ? ENTER : LEAVE
    const reverse = (frames) => [...frames].reverse().map((frame) => ({ ...frame, offset: 1 - frame.offset }))
    element.style.willChange = 'transform'
    startAnimating()
    const shellFrames = [{ transform: atButton(rect, geometry) }, { transform: AT_WINDOW }]
    const shell = element.animate(opening ? shellFrames : [...shellFrames].reverse(), timing)
    // Right at the button only the pill shows: the window's own (squashed) box fades there.
    // The window's box (white, border, shadow) is never seen at button size: it
    // only appears once it has grown well past the button, and is gone before
    // it shrinks back to it.
    const shellFade = [{ opacity: 0, offset: 0 }, { opacity: 0, offset: 0.2 }, { opacity: 1, offset: 0.5 }, { opacity: 1, offset: 1 }]
    element.animate(opening ? shellFade : reverse(shellFade), { duration: timing.duration, easing: 'linear' })
    // The copy goes where the window's top-left corner goes, without scaling.
    const faceTo = `translate3d(${geometry.x - rect.left}px, ${geometry.y - rect.top}px, 0)`
    const faceMove = [{ transform: 'translate3d(0px, 0px, 0)' }, { transform: faceTo }]
    ownFace.animate(opening ? faceMove : [...faceMove].reverse(), { ...timing, fill: 'both' })
    const faceFade = [{ opacity: 1, offset: 0 }, { opacity: 1, offset: 0.15 }, { opacity: 0, offset: 0.45 }, { opacity: 0, offset: 1 }]
    ownFace.animate(opening ? faceFade : reverse(faceFade), { duration: timing.duration, easing: 'linear', fill: 'both' })
    // The content shows only once the window is nearly full size (never seen squashed).
    const contentFade = [{ opacity: 0, offset: 0 }, { opacity: 0, offset: 0.45 }, { opacity: 1, offset: 0.8 }, { opacity: 1, offset: 1 }]
    for (const child of element.children) {
      child.animate(opening ? contentFade : reverse(contentFade), { duration: timing.duration, easing: 'linear', fill: 'both' })
    }
    onEnd(shell, () => {
      stopAnimating()
      if (run === generation) {
        element.style.willChange = ''
        for (const child of element.children) for (const animation of child.getAnimations?.() ?? []) animation.cancel()
        removeFace()
      } else {
        ownFace.remove()
      }
      done()
    })
  }

  const onEnter = (element, done) => {
    const origin = getOrigin?.() ?? navButton()
    const rect = visibleRect(origin)
    if (!rect) {
      if (!canAnimate(element)) return done()
      generation += 1
      cancelAll(element)
      onEnd(element.animate([{ opacity: 0, transform: 'scale(0.97)' }, { opacity: 1, transform: 'scale(1)' }], { duration: 200, easing: 'ease-out' }), done)
      return
    }
    hideButton(origin)
    if (!canAnimate(element)) return done()
    morph(element, origin, rect, true, done)
  }

  const onLeave = (element, done) => {
    // Back into the button it came from, or the nav button if that one is gone.
    const target = (hiddenButton?.isConnected ? hiddenButton : null) ?? getOrigin?.() ?? navButton()
    const rect = visibleRect(target)
    const finish = () => {
      showButton()
      done()
    }
    if (!rect || !canAnimate(element)) {
      if (!canAnimate(element)) return finish()
      generation += 1
      cancelAll(element)
      onEnd(element.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, easing: 'ease-in' }), finish)
      return
    }
    if (target !== hiddenButton) hideButton(target)
    morph(element, target, rect, false, finish)
  }

  // --- Click outside, window resize ----------------------------------------

  const onPointerDownOutside = (event) => {
    if (!isOpen() || !windowElement) return
    const target = event.target
    if (!(target instanceof Node) || !target.isConnected) return
    if (windowElement.contains(target)) return
    // The button that toggles the window handles its own click.
    if (target instanceof Element && target.closest(`[${TRIGGER_ATTRIBUTE}]`)) return
    onOutside()
  }

  // The screen got smaller (or bigger): keep the chosen size within the limits and on screen.
  const onResize = () => {
    Object.assign(geometry, clampSize(geometry))
    Object.assign(geometry, clampPosition(geometry, geometry))
  }

  onMounted(() => {
    document.addEventListener('pointerdown', onPointerDownOutside, true)
    window.addEventListener('resize', onResize)
  })
  onBeforeUnmount(() => {
    removeFace()
    showButton()
    running = 0
    document.documentElement.classList.remove(ANIMATING_CLASS)
    document.removeEventListener('pointerdown', onPointerDownOutside, true)
    window.removeEventListener('resize', onResize)
  })

  return {
    geometry,
    place,
    setElement,
    onDragStart,
    onDragMove,
    onDragEnd,
    onResizeStart,
    onResizeMove,
    onResizeEnd,
    onEnter,
    onLeave,
  }
}
