/** Core SQLite database barrel (connection and legacy/test sync helpers). */

export { closeAllDbs, closeDb, dbPath, getDb } from './db/dbConnection.js'
export {
  getMeta,
  runInTransaction,
  safeJsonParse,
  upsertMeta,
  writeReportToDb,
  writeStateToDb,
  writeWordBankToDb,
} from './db/dbSync.js'
