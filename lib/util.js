import { createHash } from 'node:crypto'

export const SCHEMA_VERSION = 1

export function sha256(input) {
  return createHash('sha256').update(input).digest('hex')
}

export function nowIso() {
  return new Date().toISOString()
}

export function layerError(code, message, hint) {
  const err = new Error(hint ? `[${code}] ${message} — ${hint}` : `[${code}] ${message}`)
  err.code = code
  return err
}

export function parseJson(text, fallback) {
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

export function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

export function truncate(text, max) {
  const s = String(text ?? '')
  return s.length <= max ? s : `${s.slice(0, max)}…(+${s.length - max})`
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizeRelative(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+/g, '/')
}
