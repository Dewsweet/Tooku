import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { HistoryEntry, PlayerSnapshot } from '../src/domain/models.ts';
import {
  isHistoryList, isPlayerSnapshot, isUserData, maxPlaybackStateBytes, maxUserDataBytes,
  mergeHistory, samePlaybackQueue, type PlaybackState, type UserData, type UserDocument,
} from '../src/domain/userData.ts';

export class DataError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const maxQueueAgeMs = 365 * 24 * 3600 * 1000;
export class UserStore {
  #db: DatabaseSync;
  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
    this.#db = new DatabaseSync(filename, { timeout: 5000 });
    this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;');
    const version = this.#db.prepare('PRAGMA user_version').get()?.user_version;
    if (version !== 0 && version !== 1 && version !== 2) { this.#db.close(); throw new Error('Unsupported Tooku database version'); }
    if (version === 0) {
      this.#db.exec(`BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS documents (owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS revisions (owner TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(owner, revision)) STRICT;
        CREATE TABLE IF NOT EXISTS playback (owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, queue_updated_at INTEGER NOT NULL, queue TEXT, history TEXT NOT NULL) STRICT;
        PRAGMA user_version=2; COMMIT;`);
    } else if (version === 1) {
      this.#db.exec('BEGIN IMMEDIATE');
      try {
        this.#db.exec('CREATE TABLE IF NOT EXISTS playback (owner TEXT PRIMARY KEY, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, queue_updated_at INTEGER NOT NULL, queue TEXT, history TEXT NOT NULL) STRICT;');
        const rows = this.#db.prepare('SELECT owner, updated_at, data FROM documents').all();
        const insert = this.#db.prepare('INSERT OR IGNORE INTO playback VALUES (?, ?, ?, ?, ?, ?)');
        for (const row of rows) {
          if (typeof row.owner !== 'string' || typeof row.updated_at !== 'number' || typeof row.data !== 'string') throw new Error('Invalid database row');
          const data: unknown = JSON.parse(row.data);
          if (!isUserData(data)) throw new Error('Invalid stored user data');
          if (data.queue !== null || data.history.length > 0) {
            const queueUpdatedAt = data.queue ? (data.queue.updatedAt ?? row.updated_at) : 0;
            insert.run(row.owner, 1, row.updated_at, queueUpdatedAt, data.queue ? JSON.stringify(data.queue) : null, JSON.stringify(data.history));
          }
        }
        this.#db.exec('PRAGMA user_version=2; COMMIT;');
      } catch (error) {
        this.#db.exec('ROLLBACK');
        this.#db.close();
        throw error;
      }
    }
  }
  #readDocumentRow(owner: string): UserDocument {
    const row = this.#db.prepare('SELECT revision, updated_at, data FROM documents WHERE owner=?').get(owner);
    if (!row) return { revision: 0, updatedAt: 0, data: null };
    if (typeof row.data !== 'string' || typeof row.revision !== 'number' || typeof row.updated_at !== 'number') throw new Error('Invalid database row');
    const data: unknown = JSON.parse(row.data);
    if (!isUserData(data)) throw new Error('Invalid stored user data');
    return { revision: row.revision, updatedAt: row.updated_at, data };
  }
  #readPlaybackRow(owner: string): PlaybackState | null {
    const row = this.#db.prepare('SELECT revision, updated_at, queue_updated_at, queue, history FROM playback WHERE owner=?').get(owner);
    if (!row) return null;
    if (typeof row.revision !== 'number' || typeof row.updated_at !== 'number' || typeof row.queue_updated_at !== 'number'
      || (row.queue !== null && typeof row.queue !== 'string') || typeof row.history !== 'string') throw new Error('Invalid playback database row');
    const queue: unknown = row.queue === null ? null : JSON.parse(row.queue);
    const history: unknown = JSON.parse(row.history);
    if ((queue !== null && !isPlayerSnapshot(queue)) || !isHistoryList(history)) throw new Error('Invalid stored playback data');
    return { revision: row.revision, updatedAt: row.updated_at, queueUpdatedAt: row.queue_updated_at, queue, history };
  }
  read(owner: string): UserDocument {
    const doc = this.#readDocumentRow(owner);
    if (!doc.data) return doc;
    const playback = this.#readPlaybackRow(owner);
    if (!playback) return doc;
    return { ...doc, data: { ...doc.data, queue: playback.queue, history: playback.history } };
  }
  readPlayback(owner: string): PlaybackState {
    const playback = this.#readPlaybackRow(owner);
    if (playback) return playback;
    const doc = this.#readDocumentRow(owner);
    if (doc.data) {
      return {
        revision: 0, updatedAt: doc.updatedAt,
        queueUpdatedAt: doc.data.queue ? (doc.data.queue.updatedAt ?? doc.updatedAt) : 0,
        queue: doc.data.queue, history: doc.data.history,
      };
    }
    return { revision: 0, updatedAt: 0, queueUpdatedAt: 0, queue: null, history: [] };
  }
  write(owner: string, expected: number, data: UserData, options: { preservePlayback?: boolean; now?: number } = {}): UserDocument {
    if (!Number.isSafeInteger(expected) || expected < 0 || !isUserData(data)) throw new DataError(400, '数据格式或版本无效。');
    const serializedInput = JSON.stringify(data);
    if (Buffer.byteLength(serializedInput) > maxUserDataBytes) throw new DataError(413, '账号数据超过 12 MB，请减少自定义封面。');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const currentDoc = this.#readDocumentRow(owner);
      if (currentDoc.revision !== expected) throw new DataError(409, '服务器数据已变化，请比较后选择保留的版本。');
      const currentPlayback = this.#readPlaybackRow(owner);
      const timestamp = options.now ?? Date.now();
      const effectiveData: UserData = options.preservePlayback && currentPlayback
        ? { ...data, queue: currentPlayback.queue, history: currentPlayback.history }
        : data;
      const serialized = JSON.stringify(effectiveData);
      if (Buffer.byteLength(serialized) > maxUserDataBytes) throw new DataError(413, '账号数据超过 12 MB，请减少自定义封面。');
      if (currentDoc.data) {
        const previousSnapshot = currentPlayback
          ? { ...currentDoc.data, queue: currentPlayback.queue, history: currentPlayback.history }
          : currentDoc.data;
        this.#db.prepare('INSERT INTO revisions VALUES (?, ?, ?, ?)').run(owner, currentDoc.revision, currentDoc.updatedAt, JSON.stringify(previousSnapshot));
      }
      const revision = expected + 1;
      this.#db.prepare('INSERT INTO documents VALUES (?, ?, ?, ?) ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at, data=excluded.data').run(owner, revision, timestamp, serialized);
      if (!options.preservePlayback || !currentPlayback) {
        const nextPlaybackRev = (currentPlayback?.revision ?? 0) + 1;
        const queueUpdatedAt = effectiveData.queue ? (effectiveData.queue.updatedAt ?? timestamp) : 0;
        this.#db.prepare('INSERT INTO playback VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at, queue_updated_at=excluded.queue_updated_at, queue=excluded.queue, history=excluded.history')
          .run(owner, nextPlaybackRev, timestamp, queueUpdatedAt, effectiveData.queue ? JSON.stringify(effectiveData.queue) : null, JSON.stringify(effectiveData.history));
      }
      // Keep only the last two complete versions, including images: bounded, no orphan files.
      this.#db.prepare('DELETE FROM revisions WHERE owner=? AND revision < ?').run(owner, revision - 2);
      this.#db.exec('COMMIT'); return { revision, updatedAt: timestamp, data: effectiveData };
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  syncPlayback(owner: string, input: { queue?: PlayerSnapshot | null; queueAgeMs?: number; history?: HistoryEntry[] }, timestamp = Date.now()): PlaybackState {
    if (input.queue !== undefined && input.queue !== null && !isPlayerSnapshot(input.queue)) throw new DataError(400, '播放队列格式无效。');
    if (input.history !== undefined && !isHistoryList(input.history)) throw new DataError(400, '收听历史格式无效。');
    if (input.queueAgeMs !== undefined && (typeof input.queueAgeMs !== 'number' || !Number.isFinite(input.queueAgeMs) || input.queueAgeMs < 0)) throw new DataError(400, '播放同步时间参数无效。');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#readPlaybackRow(owner);
      let nextQueue = current?.queue ?? null;
      let nextQueueUpdatedAt = current?.queueUpdatedAt ?? 0;
      let nextHistory = current?.history ?? [];
      let changed = false;

      if (input.queue !== undefined) {
        const ageMs = Math.min(Math.max(0, input.queueAgeMs ?? 0), maxQueueAgeMs);
        const effectiveQueueTime = Math.max(0, timestamp - ageMs);
        if (!current || current.queue === null || effectiveQueueTime >= current.queueUpdatedAt) {
          const candidate: PlayerSnapshot | null = input.queue ? { ...input.queue, updatedAt: effectiveQueueTime } : null;
          if (!samePlaybackQueue(nextQueue, candidate)) {
            nextQueue = candidate;
            nextQueueUpdatedAt = effectiveQueueTime;
            changed = true;
          } else if (effectiveQueueTime > nextQueueUpdatedAt) {
            nextQueue = candidate;
            nextQueueUpdatedAt = effectiveQueueTime;
          }
        }
      }

      if (input.history !== undefined) {
        const merged = mergeHistory(nextHistory, input.history);
        if (JSON.stringify(merged) !== JSON.stringify(nextHistory)) {
          nextHistory = merged;
          changed = true;
        }
      }

      const queueJson = nextQueue ? JSON.stringify(nextQueue) : null;
      const historyJson = JSON.stringify(nextHistory);
      if (Buffer.byteLength((queueJson ?? '') + historyJson) > maxPlaybackStateBytes) throw new DataError(413, '播放记录数据过大。');

      if (!changed && current) {
        this.#db.exec('COMMIT');
        return current;
      }

      const nextRevision = (current?.revision ?? 0) + 1;
      this.#db.prepare('INSERT INTO playback VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(owner) DO UPDATE SET revision=excluded.revision, updated_at=excluded.updated_at, queue_updated_at=excluded.queue_updated_at, queue=excluded.queue, history=excluded.history')
        .run(owner, nextRevision, timestamp, nextQueueUpdatedAt, queueJson, historyJson);
      this.#db.exec('COMMIT');
      return { revision: nextRevision, updatedAt: timestamp, queueUpdatedAt: nextQueueUpdatedAt, queue: nextQueue, history: nextHistory };
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }
  previous(owner: string): UserDocument[] {
    return this.#db.prepare('SELECT revision, updated_at, data FROM revisions WHERE owner=? ORDER BY revision DESC').all(owner).map((r) => {
      const data: unknown = typeof r.data === 'string' ? JSON.parse(r.data) : null;
      if (!isUserData(data) || typeof r.revision !== 'number' || typeof r.updated_at !== 'number') throw new Error('Invalid revision');
      return { revision: r.revision, updatedAt: r.updated_at, data };
    });
  }
  close() { this.#db.close(); }
}
