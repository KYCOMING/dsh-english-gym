/** Core SQLite database barrel (connection and legacy/test sync helpers). */

export { closeAllDbs, closeDb, dbPath, getDb } from './db/dbConnection.js'
export {
  deleteWordBankFromDb,
  getMeta,
  runInTransaction,
  safeJsonParse,
  syncBuiltinMorphemesToDb,
  syncBuiltinWordBanksToDb,
  upsertMeta,
  writeAffixToDb,
  writeReportToDb,
  writeStateToDb,
  writeWordBankToDb,
  writeWordMorphemeToDb,
} from './db/dbSync.js'
