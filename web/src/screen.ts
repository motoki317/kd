export const NARROW_SCREEN_QUERY = '(max-width: 640px)'

// jsdom does not implement matchMedia.
export const isNarrowScreen = (): boolean =>
  typeof matchMedia === 'function' && matchMedia(NARROW_SCREEN_QUERY).matches
