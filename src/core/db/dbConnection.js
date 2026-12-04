import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DB_FILENAME, SCHEMA_SQL, SCHEMA_VERSION } from './dbSchema.js'
import { migrateLegacyJsonIfNeeded, migrateSchemaIfNeeded } from './dbMigrate.js'

const dbCache = new Map()
let exitHookRegistered = false

export function dbPath(dir) {
  return path.join(dir, DB_FILENAME)
}

export function getDb(dir) {
  const key = path.resolve(dir)
  const file = dbPath(key)
  const cached = dbCache.get(key)
  if (cached) {
    try {
      const stat = fs.statSync(file)
      if (stat.ino === cached.ino && stat.dev === cached.dev) {
        return cached.db
      }
    } catch {
      /* file vanished or replaced; reopen below */
    }
    try {
      cached.db.close()
    } catch {
      /* ignore */
    }
    dbCache.delete(key)
  }

  fs.mkdirSync(key, { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL;')
  db.exec('PRAGMA synchronous = NORMAL;')
  db.exec('PRAGMA busy_timeout = 5000;')
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec(SCHEMA_SQL)

  migrateLegacyJsonIfNeeded(db, key)
  migrateSchemaIfNeeded(db, SCHEMA_VERSION)

  const stat = fs.statSync(file)
  dbCache.set(key, { db, file, ino: stat.ino, dev: stat.dev })

  if (!exitHookRegistered) {
    exitHookRegistered = true
    process.once('exit', closeAllDbs)
  }

  return db
}

export function closeDb(dir) {
  const key = path.resolve(dir)
  const cached = dbCache.get(key)
  if (!cached) return
  dbCache.delete(key)
  try {
    cached.db.close()
  } catch {
    /* ignore */
  }
}

export function closeAllDbs() {
  for (const [key, cached] of dbCache.entries()) {
    dbCache.delete(key)
    try {
      cached.db.close()
    } catch {
      /* ignore */
    }
  }
}
