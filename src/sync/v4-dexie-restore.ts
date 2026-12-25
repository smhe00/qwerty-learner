import { secureRandomUuid } from './sha256-compat'
import Dexie from 'dexie'
import 'dexie-export-import'
import { createDexieImportBlob } from '@/utils/db/dexie-import-blob'

type ExportData = {
  data: {
    databaseName: string
    databaseVersion: number
    tables: { name: string; schema: string; rowCount?: number }[]
    data: { tableName: string; rows: unknown[] }[]
  }
}

// All scratch databases are disposable. Validate and decode every batch
// before opening a single replace transaction on the active database.
export async function decodeV4Batches(db: Dexie, database: unknown, acceptVersionDiff = true): Promise<void> {
  const source = database as ExportData
  const { tables, data } = source.data
  const known = new Set(db.tables.map(t => t.name))
  if (tables.length !== known.size || data.length !== known.size ||
    new Set(tables.map(t => t.name)).size !== known.size ||
    new Set(data.map(t => t.tableName)).size !== known.size ||
    tables.some(t => !known.has(t.name)) || data.some(t => !known.has(t.tableName))) {
    throw Error('Incomplete V4 table inventory')
  }
  if (db.name !== source.data.databaseName) throw Error('V4 database name mismatch')
  for (const entry of data) {
    const table = tables.find(t => t.name === entry.tableName)
    if (!table) throw Error('Missing V4 table schema')
    if (table.rowCount !== undefined && table.rowCount !== entry.rows.length) throw Error('V4 table size mismatch')
    for (let start = 0; start < entry.rows.length || start === 0; start += BATCH) {
      const rows = entry.rows.slice(start, start + BATCH)
      const part = {
        ...source,
        data: {
          ...source.data,
          tables: [{ ...table, rowCount: rows.length }],
          data: [{ ...entry, rows }],
        },
      }
      await db.import(createDexieImportBlob(JSON.stringify(part)), {
        acceptVersionDiff,
        acceptNameDiff: false,
        acceptMissingTables: false,
        acceptChangedPrimaryKey: false,
        overwriteValues: false,
        clearTablesBeforeImport: false,
      })
    }
    if (await db.table(entry.tableName).count() !== entry.rows.length) throw Error('Incomplete V4 table import')
  }
}

const BATCH = 1000

export async function restoreDexieTables(db: Dexie, database: unknown): Promise<void> {
  const source = database as ExportData
  if (db.name !== source.data.databaseName) throw Error('V4 database name mismatch')
  const stage = new Dexie('qwerty-v4-restore-' + secureRandomUuid())
  try {
    stage.version(db.verno).stores(Object.fromEntries(db.tables.map(t => [
      t.name, [t.schema.primKey.src, ...t.schema.indexes.map(i => i.src)].join(','),
    ])))
    await decodeV4Batches(stage, { ...source, data: { ...source.data, databaseName: stage.name } })
    await db.transaction('rw', db.tables, async () => {
      for (const table of db.tables) {
        await table.clear()
        const from = stage.table(table.name)
        const entry = source.data.data.find(t => t.tableName === table.name)
        if (!entry) throw Error('Missing V4 table data')
        const expected = entry.rows.length
        let lastKey: unknown
        for (let i = 0; i < expected; i += BATCH) {
          // Read the staged database outside the live write transaction.
          const rows = await Dexie.waitFor(Dexie.ignoreTransaction(() => {
            const page = i === 0 ? from.toCollection() : from.where(':id').above(lastKey)
            return page.limit(BATCH).raw().toArray()
          }))
          if (!rows.length) throw Error('Missing V4 restore batch')
          await table.bulkAdd(rows)
          lastKey = rows[rows.length - 1][table.schema.primKey.name]
        }
        if (await table.count() !== expected) throw Error('V4 restored table size mismatch')
      }
    })
  } finally {
    stage.close()
    await stage.delete()
  }
}
