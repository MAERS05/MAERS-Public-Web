/** 在应用挂载前恢复主题，避免页面第一次绘制时闪为默认配色。 */

(() => {
  const themes = [
    { value: 'white', label: '白色', background: '#fefefe', swatch: '#fefefe' },
    { value: 'wine', label: '酒红', background: '#f8f5ef', toolbar: '#eee4dc', swatch: '#5b3543' },
    { value: 'black', label: '黑色', background: '#010101', swatch: '#010101' },
  ]
  const storageKey = 'maers:light-theme'
  const system = window.matchMedia('(prefers-color-scheme: dark)')
  const root = document.documentElement
  const themeColor = document.querySelector('meta[name="theme-color"]')
  const listeners = new Set()
  let lightTheme = 'wine'

  function apply(theme) {
    if (root.dataset.theme === theme.value) return
    root.dataset.theme = theme.value
    root.classList.toggle('dark', theme.value === 'black')
    root.style.backgroundColor = 'var(--background, ' + theme.background + ')'
    if (themeColor) themeColor.content = theme.toolbar ?? theme.background
    for (const listener of listeners) listener()
  }

  function followSystem() {
    try {
      const saved = localStorage.getItem(storageKey)
      if (saved === 'wine' || saved === 'white') lightTheme = saved
    } catch { /* Use this page's light choice when storage is unavailable. */ }
    apply(themes.find(({ value }) => value === (system.matches ? 'black' : lightTheme)))
  }

  window.maersTheme = {
    themes,
    getSnapshot: () => root.dataset.theme,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    select(value) {
      const theme = themes.find((option) => option.value === value)
      if (!theme) return
      if (value !== 'black') {
        lightTheme = value
        try { localStorage.setItem(storageKey, value) } catch { /* This page can still change theme. */ }
      }
      apply(theme)
    },
  }

  followSystem()
  system.addEventListener('change', followSystem)
  window.addEventListener('pageshow', (event) => { if (event.persisted) followSystem() })
})()
