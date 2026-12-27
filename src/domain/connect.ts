import type { PlaybackSource, QueueEntry, Track } from './models.ts';
import { isPlaybackSource, isPlayerSnapshot, isSourceIndex } from './userData.ts';

export type DevicePlatform = 'desktop' | 'mobile';
export type ConnectPlaybackStatus = 'idle' | 'loading' | 'playing' | 'paused' | 'buffering' | 'blocked' | 'error';

export interface ConnectDevice {
  id: string;
  name: string;
  platform: DevicePlatform;
  connectedAt: number;
  lastSeen: number;
}

export interface ConnectPlaybackState {
  entries: QueueEntry[];
  currentId: string | null;
  status: ConnectPlaybackStatus;
  position: number;
  duration: number;
  repeat: 'off' | 'all' | 'one';
  shuffle: boolean;
  originalOrder?: string[];
  updatedAt: number;
}

export interface ConnectSnapshot {
  owner: string;
  activeDeviceId: string | null;
  devices: ConnectDevice[];
  playback: ConnectPlaybackState | null;
  version: number;
}

export interface ConnectPlaybackPatch {
  queueSignature: string;
  currentId: string | null;
  status: ConnectPlaybackStatus;
  position: number;
  duration: number;
  repeat: 'off' | 'all' | 'one';
  shuffle: boolean;
  updatedAt: number;
}

export interface ConnectProgressEvent {
  version: number;
  activeDeviceId: string | null;
  queueSignature: string;
  currentId: string | null;
  status: ConnectPlaybackStatus;
  position: number;
  duration: number;
  repeat: 'off' | 'all' | 'one';
  shuffle: boolean;
  updatedAt: number;
}

export interface ConnectTransferEvent {
  targetDeviceId: string;
  fromDeviceId: string | null;
  play: boolean;
  playback: ConnectPlaybackState | null;
  transferId?: number;
}

export type ConnectCommand =
  | { type: 'play' }
  | { type: 'pause' }
  | { type: 'toggle' }
  | { type: 'next' }
  | { type: 'previous' }
  | { type: 'seek'; position: number }
  | { type: 'select'; entryId: string }
  | { type: 'replace'; tracks: Track[]; index: number; source?: PlaybackSource; shuffle?: boolean }
  | { type: 'append'; tracks: Track[]; next: boolean; source?: PlaybackSource; sourceIndices?: number[] }
  | { type: 'move'; from: number; to: number }
  | { type: 'remove'; entryId: string }
  | { type: 'repeat' }
  | { type: 'shuffle' }
  | { type: 'restoreQueue'; snapshot: { entries: QueueEntry[]; currentId: string | null; position: number; shuffle?: boolean; originalOrder?: string[] } };

export const maxConnectBodyBytes = 2 * 1024 * 1024;

const record = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every((k) => allowed.includes(k));
const finite = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const safeId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 2048 && !/[?&#/\\]/.test(v) && [...v].every((c) => c.charCodeAt(0) >= 32);

export const isDeviceId = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);
export const isDevicePlatform = (v: unknown): v is DevicePlatform => v === 'desktop' || v === 'mobile';
export function normalizeDeviceName(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const trimmed = v.replace(/\s+/g, ' ').trim();
  if (!trimmed || trimmed.length > 64) return null;
  if ([...trimmed].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) return null;
  return trimmed;
}

const playbackStatuses: ConnectPlaybackStatus[] = ['idle', 'loading', 'playing', 'paused', 'buffering', 'blocked', 'error'];

export function isConnectPlaybackState(v: unknown): v is ConnectPlaybackState {
  if (!record(v) || !keys(v, ['entries', 'currentId', 'status', 'position', 'duration', 'repeat', 'shuffle', 'originalOrder', 'updatedAt'])) return false;
  if (!playbackStatuses.includes(String(v.status) as ConnectPlaybackStatus)) return false;
  if (!finite(v.duration, 0, 1e9) || !finite(v.updatedAt, 0, 1e16) || typeof v.shuffle !== 'boolean') return false;
  return isPlayerSnapshot({
    version: 1,
    entries: v.entries,
    currentId: v.currentId,
    position: v.position,
    repeat: v.repeat,
    volume: 0.7,
    shuffle: v.shuffle,
    ...(v.originalOrder !== undefined ? { originalOrder: v.originalOrder } : {}),
  });
}

function isTrackList(v: unknown): v is Track[] {
  if (!Array.isArray(v) || v.length === 0 || v.length > 5000) return false;
  return isPlayerSnapshot({
    version: 1,
    entries: v.map((track, i) => ({ entryId: `t-${i}`, track })),
    currentId: null,
    position: 0,
    repeat: 'off',
    volume: 0.7,
  });
}

export function isConnectCommand(v: unknown): v is ConnectCommand {
  if (!record(v) || typeof v.type !== 'string') return false;
  switch (v.type) {
    case 'play':
    case 'pause':
    case 'toggle':
    case 'next':
    case 'previous':
    case 'repeat':
    case 'shuffle':
      return keys(v, ['type']);
    case 'seek':
      return keys(v, ['type', 'position']) && finite(v.position, 0, 1e9);
    case 'select':
    case 'remove':
      return keys(v, ['type', 'entryId']) && safeId(v.entryId);
    case 'move':
      return keys(v, ['type', 'from', 'to']) && finite(v.from, 0, 5000) && Number.isInteger(v.from) && finite(v.to, 0, 5000) && Number.isInteger(v.to);
    case 'replace':
      return keys(v, ['type', 'tracks', 'index', 'source', 'shuffle'])
        && isTrackList(v.tracks)
        && finite(v.index, 0, v.tracks.length) && Number.isInteger(v.index)
        && (v.source === undefined || isPlaybackSource(v.source))
        && (v.shuffle === undefined || typeof v.shuffle === 'boolean');
    case 'append':
      return keys(v, ['type', 'tracks', 'next', 'source', 'sourceIndices'])
        && isTrackList(v.tracks)
        && typeof v.next === 'boolean'
        && (v.source === undefined || isPlaybackSource(v.source))
        && (v.sourceIndices === undefined || (Array.isArray(v.sourceIndices) && v.sourceIndices.length <= v.tracks.length && v.sourceIndices.every(isSourceIndex)));
    case 'restoreQueue':
      return keys(v, ['type', 'snapshot']) && record(v.snapshot)
        && keys(v.snapshot, ['entries', 'currentId', 'position', 'shuffle', 'originalOrder'])
        && isPlayerSnapshot({
          version: 1,
          entries: v.snapshot.entries,
          currentId: v.snapshot.currentId,
          position: v.snapshot.position,
          repeat: 'off',
          volume: 0.7,
          ...(v.snapshot.shuffle !== undefined ? { shuffle: v.snapshot.shuffle } : {}),
          ...(v.snapshot.originalOrder !== undefined ? { originalOrder: v.snapshot.originalOrder } : {}),
        });
    default:
      return false;
  }
}

export function isConnectDevice(v: unknown): v is ConnectDevice {
  return record(v) && keys(v, ['id', 'name', 'platform', 'connectedAt', 'lastSeen'])
    && isDeviceId(v.id) && normalizeDeviceName(v.name) !== null && isDevicePlatform(v.platform)
    && finite(v.connectedAt, 0, 1e16) && finite(v.lastSeen, 0, 1e16);
}

export function isConnectSnapshot(v: unknown): v is ConnectSnapshot {
  return record(v) && keys(v, ['owner', 'activeDeviceId', 'devices', 'playback', 'version'])
    && typeof v.owner === 'string' && v.owner.length > 0
    && (v.activeDeviceId === null || isDeviceId(v.activeDeviceId))
    && Array.isArray(v.devices) && v.devices.length <= 50 && v.devices.every(isConnectDevice)
    && (v.playback === null || isConnectPlaybackState(v.playback))
    && Number.isSafeInteger(v.version) && typeof v.version === 'number' && v.version >= 0;
}

export function isConnectTransferEvent(v: unknown): v is ConnectTransferEvent {
  return record(v) && keys(v, ['targetDeviceId', 'fromDeviceId', 'play', 'playback', 'transferId'])
    && isDeviceId(v.targetDeviceId)
    && (v.fromDeviceId === null || isDeviceId(v.fromDeviceId))
    && typeof v.play === 'boolean'
    && (v.playback === null || isConnectPlaybackState(v.playback))
    && (v.transferId === undefined || (typeof v.transferId === 'number' && Number.isSafeInteger(v.transferId) && v.transferId >= 0));
}

export function isConnectPlaybackPatch(v: unknown): v is ConnectPlaybackPatch {
  return record(v) && keys(v, ['queueSignature', 'currentId', 'status', 'position', 'duration', 'repeat', 'shuffle', 'updatedAt'])
    && typeof v.queueSignature === 'string' && v.queueSignature.length > 0 && v.queueSignature.length <= 128
    && (v.currentId === null || safeId(v.currentId))
    && playbackStatuses.includes(String(v.status) as ConnectPlaybackStatus)
    && finite(v.position, 0, 1e9)
    && finite(v.duration, 0, 1e9)
    && ['off', 'all', 'one'].includes(String(v.repeat))
    && typeof v.shuffle === 'boolean'
    && finite(v.updatedAt, 0, 1e16);
}

export function isConnectProgressEvent(v: unknown): v is ConnectProgressEvent {
  return record(v) && keys(v, ['version', 'activeDeviceId', 'queueSignature', 'currentId', 'status', 'position', 'duration', 'repeat', 'shuffle', 'updatedAt'])
    && Number.isSafeInteger(v.version) && typeof v.version === 'number' && v.version >= 0
    && (v.activeDeviceId === null || isDeviceId(v.activeDeviceId))
    && typeof v.queueSignature === 'string' && v.queueSignature.length > 0 && v.queueSignature.length <= 128
    && (v.currentId === null || safeId(v.currentId))
    && playbackStatuses.includes(String(v.status) as ConnectPlaybackStatus)
    && finite(v.position, 0, 1e9)
    && finite(v.duration, 0, 1e9)
    && ['off', 'all', 'one'].includes(String(v.repeat))
    && typeof v.shuffle === 'boolean'
    && finite(v.updatedAt, 0, 1e16);
}

export function connectQueueSignature(entries: readonly QueueEntry[], originalOrder?: readonly string[]): string {
  // Fast FNV-1a 32-bit hash over entry IDs, track IDs and optional originalOrder to detect queue changes.
  let hash = 0x811c9dc5;
  const mix = (value: string) => {
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 0x01000193);
    }
    hash ^= 0x1f;
    hash = Math.imul(hash, 0x01000193);
  };
  for (const entry of entries) {
    mix(entry.entryId);
    mix(entry.track.id);
  }
  if (originalOrder?.length) {
    mix('#');
    for (const id of originalOrder) mix(id);
  }
  return `${entries.length}:${(hash >>> 0).toString(36)}`;
}

export function extrapolatePlaybackPosition(playback: ConnectPlaybackState, nowMs: number): number {
  if (playback.status !== 'playing') return playback.position;
  const elapsed = Math.max(0, (nowMs - playback.updatedAt) / 1000);
  const next = playback.position + elapsed;
  return playback.duration > 0 ? Math.min(playback.duration, next) : next;
}
