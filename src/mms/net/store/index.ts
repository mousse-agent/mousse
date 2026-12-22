import type { DatabaseSync } from 'node:sqlite'
import { NetDatabase } from './database'
import type { DatabaseOptions } from './database'
import { SqliteStreamStore } from './streams'
import type { MetaSnapshotValidator } from './streams'
import { SqliteOutbox } from './outbox'
import { SqliteExecutionLedger } from './executions'
import { FileBlobStore } from './blobs'

export interface SqliteNetStoreOptions extends DatabaseOptions {
  validateMetaSnapshot?: MetaSnapshotValidator
  afterStored?: (
    record: import('../../../shared/net').StoredRecord,
    descriptor: import('../../../shared/net').StreamDescriptor
  ) => void
}

/** Profile-owned durable services. Callbacks share this database/transaction. */
export class SqliteNetStore {
  readonly database: DatabaseSync
  readonly streams: SqliteStreamStore
  readonly outbox: SqliteOutbox
  readonly executions: SqliteExecutionLedger
  readonly blobs: FileBlobStore
  private readonly owner: NetDatabase
  constructor(options: SqliteNetStoreOptions) {
    this.owner = new NetDatabase(options)
    this.database = this.owner.database
    this.streams = new SqliteStreamStore(
      this.owner,
      options.validateMetaSnapshot,
      options.afterStored
    )
    this.outbox = new SqliteOutbox(this.owner)
    this.executions = new SqliteExecutionLedger(this.owner)
    try {
      this.blobs = new FileBlobStore(this.owner)
    } catch (error) {
      this.owner.close()
      throw error
    }
  }
  transaction<T>(work: () => T): T {
    return this.owner.transaction(work)
  }
  afterCommit(callback: () => void): void {
    this.owner.afterCommit(callback)
  }
  close(): void {
    this.streams.close()
    this.blobs.close()
    this.owner.close()
  }
}

export { SqliteStreamStore } from './streams'
export type { MetaSnapshotValidator } from './streams'
export { SqliteOutbox } from './outbox'
export { SqliteExecutionLedger } from './executions'
export { FileBlobStore } from './blobs'
export { SqliteBridgeAudit } from './audit'
export type { BridgeAuditEntry, BridgeReadTotal } from './audit'
export { SqliteNodePolicy } from './nodePolicy'
export type { NodePolicy, NodePolicyChange, NodePolicyEvent } from './nodePolicy'
