import { getDb, getMeta, upsertMeta } from '#core/db.js'

/** Read persisted settings object from kv_meta without loading the rest of the database. */
export function readSettings(dir) {
  const raw = getMeta(getDb(dir), 'settings', {})
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

/** Persist normalized settings object into kv_meta. */
export function writeSettings(dir, settings) {
  upsertMeta(getDb(dir), 'settings', settings && typeof settings === 'object' ? settings : {})
}

/** Atomically patch specific keys on persisted settings without touching other tables. */
export function patchSettings(dir, patch) {
  const cur = readSettings(dir)
  const next = { ...cur, ...(patch && typeof patch === 'object' ? patch : {}) }
  writeSettings(dir, next)
  return next
}
