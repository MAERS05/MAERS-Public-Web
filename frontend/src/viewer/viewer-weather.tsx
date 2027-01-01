/** 观看端天气显示，短期复用查询结果，失败时可继续浏览。 */

import { createElement, useEffect, useState } from 'react'
import { CloudFogIcon, CloudIcon, CloudLightningIcon, CloudMoonIcon, CloudRainIcon, CloudSnowIcon, CloudSunIcon, MoonIcon, SunIcon, WindIcon } from 'lucide-react'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@/components/ui/popover'

const weatherUrl = 'https://uapis.cn/api/v1/misc/weather'
const cacheKey = 'maers:viewer-weather:v2'
const refreshInterval = 30 * 60_000

type Weather = {
  weather: string
  weather_icon: number
  province: string
  city: string
  district: string
  temperature: number | null
}
type WeatherReading = { value: Weather | null; expiresAt: number }

function parseWeather(value: unknown): Weather | null {
  if (!value || typeof value !== 'object') return null
  const { weather, weather_icon, weather_code, province, city, district, temperature } = value as Partial<Record<keyof Weather | 'weather_code', unknown>>
  if (typeof weather !== 'string' || !weather.trim()) return null

  const icon = weather_icon ?? weather_code
  const code = typeof icon === 'string' || typeof icon === 'number' ? Number(icon) : 0
  const region = (name: unknown) => typeof name === 'string' ? name.trim() : ''
  return {
    weather: weather.trim(),
    weather_icon: Number.isInteger(code) ? code : 0,
    province: region(province),
    city: region(city),
    district: region(district),
    temperature: typeof temperature === 'number' && Number.isFinite(temperature) ? temperature : null,
  }
}

function weatherLocation({ province, city, district }: Weather) {
  const regions = new Map<string, string>()
  for (const name of [province, city, district]) {
    const key = name.replace(/[省市]$/, '')
    if (key && !regions.has(key)) regions.set(key, name)
  }
  return [...regions.values()].join(' · ')
}

function readSavedWeather(): WeatherReading | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(cacheKey) ?? 'null')
    if (!saved || !Number.isFinite(saved.expiresAt) || saved.expiresAt <= Date.now()) return null
    const value = parseWeather(saved.value)
    return value ? { value, expiresAt: saved.expiresAt } : null
  } catch { return null }
}

let latest = readSavedWeather()
let pending: Promise<WeatherReading> | null = null

async function requestWeather() {
  try {
    const response = await fetch(weatherUrl, {
      credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(6_000),
    })
    return response.ok ? parseWeather(await response.json()) : null
  } catch { return null }
}

function loadWeather(): Promise<WeatherReading> {
  if (latest && latest.expiresAt > Date.now()) return Promise.resolve(latest)
  return pending ??= requestWeather().then((value) => {
    const reading = { value, expiresAt: Date.now() + refreshInterval }
    latest = reading
    if (value) {
      try { sessionStorage.setItem(cacheKey, JSON.stringify(reading)) } catch { /* The current page still has the reading. */ }
    }
    return reading
  }).finally(() => { pending = null })
}

function weatherIcon({ weather, weather_icon: code }: Weather) {
  if (code === 100) return SunIcon
  if (code === 150) return MoonIcon
  if (code >= 101 && code <= 103) return CloudSunIcon
  if (code >= 151 && code <= 153) return CloudMoonIcon
  if ((code >= 302 && code <= 304) || weather.includes('雷')) return CloudLightningIcon
  if ((code >= 400 && code < 500) || /雪|冰雹/.test(weather)) return CloudSnowIcon
  if ((code >= 300 && code < 400) || weather.includes('雨')) return CloudRainIcon
  if ((code >= 500 && code < 600) || /雾|霾|尘|沙/.test(weather)) return CloudFogIcon
  if (/^晴(?:朗)?$/.test(weather)) return SunIcon
  if (/少云|多云|晴间/.test(weather)) return CloudSunIcon
  if (weather.includes('风')) return WindIcon
  return CloudIcon
}

export function ViewerWeather() {
  const [weather, setWeather] = useState(() => latest && latest.expiresAt > Date.now() ? latest.value : null)

  useEffect(() => {
    let active = true
    let timer: number | undefined
    function refresh() {
      if (document.hidden) return
      void loadWeather().then(({ value, expiresAt }) => {
        if (!active) return
        setWeather(value)
        window.clearTimeout(timer)
        timer = window.setTimeout(refresh, Math.max(0, expiresAt - Date.now()))
      })
    }
    refresh()
    document.addEventListener('visibilitychange', refresh)
    return () => {
      active = false
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [])

  if (!weather) return null
  const location = weatherLocation(weather)
  const indicator = <>{createElement(weatherIcon(weather), { 'aria-hidden': true })}<span>{weather.weather}</span></>

  if (!location && weather.temperature === null) return <span className="viewer-weather">{indicator}</span>

  return <Popover>
    <PopoverTrigger type="button" className="viewer-weather" aria-label={`${weather.weather}，查看天气详情`}>
      {indicator}
    </PopoverTrigger>
    <PopoverContent align="end" className="w-fit gap-2 px-3.5 py-3">
      <PopoverTitle className="sr-only">当地天气</PopoverTitle>
      {location ? <p className="text-xs wrap-anywhere text-muted-foreground">{location}</p> : null}
      {weather.temperature !== null ? <p className="text-xl leading-none font-medium tabular-nums">{weather.temperature}°C</p> : null}
    </PopoverContent>
  </Popover>
}
