// 本模块负责用户偏好：读取、修改、存储，并在变化时通知界面。

const FONT = { min: 10, max: 32, default: 15 }
const DEFAULTS = { theme: 'system', fontSize: FONT.default, wrap: true, lineNumbers: true }

export async function loadPreferences({ platform, onError }) {
  const values = { ...DEFAULTS, ...(await platform.load('preferences')) }
  const listeners = []

  function set(key, value) {
    values[key] = value
    listeners.forEach((listener) => listener(values))
    platform.store('preferences', values).catch(onError)
  }

  return {
    get: (key) => values[key],
    set,
    toggle: (key) => set(key, !values[key]),

    /** step 为 0 时恢复默认字号。 */
    zoom(step) {
      const size = step ? values.fontSize + step : FONT.default
      set('fontSize', Math.min(FONT.max, Math.max(FONT.min, size)))
    },

    /** 立即用当前值调用一次，之后每次变化再调用。 */
    subscribe(listener) {
      listeners.push(listener)
      listener(values)
    },
  }
}
