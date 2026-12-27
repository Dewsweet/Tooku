import type { HistoryEntry, PlaybackSource, PlayerSnapshot, Track } from './models.ts';
import { isLyricsSettings, type LyricsSettings } from './lyrics/types.ts';
import { isRecommendationProfile, type RecommendationProfile } from './recommendations.ts';

export interface UserPreferences {
  theme: 'light' | 'dark' | 'system'; accent: string; sidePanel: boolean; panelWidth: number; trackColumns: number[];
  panelSections: { id: 'cover' | 'lyrics' | 'details' | 'queue'; enabled: boolean }[];
  lyricSize: number; lyricDelay: number; reducedMotion: boolean; shortcuts: boolean;
  fadeDurationMs?: number;
}
export interface UserOrganization {
  activeId?: string; defaultId?: string;
  folders: { id: string; name: string; libraryId: string; parentId: string | null }[];
  placements: Record<string, { libraryId: string; folderId: string | null }>;
  views: Record<string, 'playlists' | 'songs' | 'albums'>; order?: Record<string, string[]>;
  collapsedFolders?: string[];
}
export interface UserData {
  version: 1;
  preferences: UserPreferences;
  profile: { avatar?: string; playlistCovers: Record<string, string>; artistCovers?: Record<string, string> };
  organization: UserOrganization;
  queue: PlayerSnapshot | null;
  history: HistoryEntry[];
  lyrics?: LyricsSettings;
  recommendations?: RecommendationProfile;
}
export interface UserDocument { revision: number; updatedAt: number; data: UserData | null }
export interface PlaybackState { revision: number; updatedAt: number; queueUpdatedAt: number; queue: PlayerSnapshot | null; history: HistoryEntry[] }
export interface UserBackup { format: 'tooku-user-data'; version: 1; owner: string; exportedAt: number; data: UserData }
export const maxUserDataBytes = 12 * 1024 * 1024;
export const maxPlaybackStateBytes = 2 * 1024 * 1024;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const keys = (v: Record<string, unknown>, allowed: string[]) => Object.keys(v).every((k) => allowed.includes(k));
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 2048;
// IDs are opaque, never authenticated media URLs. Arbitrary text (titles/comments) is safe to preserve.
const id = (v: unknown): v is string => text(v) && v.length > 0 && !/[?&#/\\]/.test(v) && [...v].every((c) => c.charCodeAt(0) >= 32);
const optionalId = (v: unknown) => v === undefined || id(v);
const finite = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
const map = (v: unknown, check: (item: unknown) => boolean) => record(v) && Object.keys(v).length <= 10000 && Object.entries(v).every(([k, item]) => k !== '__proto__' && k !== 'constructor' && k !== 'prototype' && text(k) && check(item));
const image = (v: unknown) => typeof v === 'string' && v.length <= 2 * 1024 * 1024 && /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(v);
export function isPlaybackSource(v: unknown): v is PlaybackSource {
  return record(v) && keys(v, ['kind', 'id', 'libraryId']) && ['album', 'playlist', 'artist', 'collection'].includes(String(v.kind)) && id(v.id) && optionalId(v.libraryId);
}
export const isSourceIndex = (value: unknown): value is number => finite(value, 0, 1e9) && Number.isInteger(value);
function validTrack(v: unknown): v is Track {
  if (!record(v) || !keys(v, ['id', 'title', 'artist', 'album', 'albumId', 'artistId', 'artists', 'coverArt', 'duration', 'track', 'discNumber', 'suffix', 'bitRate', 'starred'])) return false;
  return id(v.id) && text(v.title) && text(v.artist) && ['album', 'suffix', 'starred'].every((k) => v[k] === undefined || text(v[k]))
    && ['albumId', 'artistId', 'coverArt'].every((k) => optionalId(v[k]))
    && ['duration', 'track', 'discNumber', 'bitRate'].every((k) => v[k] === undefined || finite(v[k], 0, 1e9))
    && (v.artists === undefined || Array.isArray(v.artists) && v.artists.length <= 100 && v.artists.every((a) => record(a) && keys(a, ['id', 'name']) && optionalId(a.id) && text(a.name)));
}
export function isPlayerSnapshot(q: unknown): q is PlayerSnapshot {
  if (!record(q) || !keys(q, ['version', 'entries', 'currentId', 'position', 'repeat', 'volume', 'shuffle', 'originalOrder', 'updatedAt']) || q.version !== 1
    || !Array.isArray(q.entries) || q.entries.length > 5000 || !q.entries.every((e) => record(e) && keys(e, ['entryId', 'track', 'source', 'sourceIndex']) && id(e.entryId) && validTrack(e.track) && (e.source === undefined || isPlaybackSource(e.source)) && (e.sourceIndex === undefined || isPlaybackSource(e.source) && isSourceIndex(e.sourceIndex)))
    || new Set(q.entries.map((e) => e.entryId)).size !== q.entries.length || q.currentId !== null && !q.entries.some((e) => e.entryId === q.currentId)
    || !finite(q.position, 0, 1e9) || !finite(q.volume, 0, 1) || !['off', 'all', 'one'].includes(String(q.repeat))
    || q.updatedAt !== undefined && !finite(q.updatedAt, 0, 1e16)) return false;
  const entryIds = new Set(q.entries.map((e) => e.entryId));
  return !(q.shuffle !== undefined && typeof q.shuffle !== 'boolean'
    || q.originalOrder !== undefined && (!Array.isArray(q.originalOrder) || q.originalOrder.length !== entryIds.size || new Set(q.originalOrder).size !== entryIds.size || !q.originalOrder.every((entryId) => entryIds.has(entryId))));
}
export function isHistoryList(v: unknown): v is HistoryEntry[] {
  return Array.isArray(v) && v.length <= 200 && v.every((h) => record(h) && keys(h, ['occurrenceId', 'track', 'listenedAt', 'submitted']) && id(h.occurrenceId) && validTrack(h.track) && finite(h.listenedAt, 0, 1e16) && typeof h.submitted === 'boolean');
}
export function isPlaybackState(v: unknown): v is PlaybackState {
  return record(v) && keys(v, ['revision', 'updatedAt', 'queueUpdatedAt', 'queue', 'history'])
    && Number.isSafeInteger(v.revision) && typeof v.revision === 'number' && v.revision >= 0
    && finite(v.updatedAt, 0, 1e16) && finite(v.queueUpdatedAt, 0, 1e16)
    && (v.queue === null || isPlayerSnapshot(v.queue)) && isHistoryList(v.history);
}
export function mergeHistory(primary: HistoryEntry[], secondary: HistoryEntry[]): HistoryEntry[] {
  const byId = new Map<string, HistoryEntry>();
  for (const list of [primary, secondary]) {
    for (const item of list) {
      const existing = byId.get(item.occurrenceId);
      if (!existing) byId.set(item.occurrenceId, item);
      else {
        const preferred = item.submitted && !existing.submitted ? item : existing;
        byId.set(item.occurrenceId, { ...preferred, listenedAt: Math.max(existing.listenedAt, item.listenedAt), submitted: existing.submitted || item.submitted });
      }
    }
  }
  return [...byId.values()].sort((a, b) => b.listenedAt - a.listenedAt || a.occurrenceId.localeCompare(b.occurrenceId)).slice(0, 200);
}
function normalizedQueueForCompare(q: PlayerSnapshot | null) {
  if (!q) return null;
  const { entries, currentId, position, repeat, shuffle, originalOrder } = q;
  return { entries, currentId, position, repeat, ...(shuffle ? { shuffle, originalOrder } : {}) };
}
export function samePlaybackQueue(a: PlayerSnapshot | null, b: PlayerSnapshot | null) {
  return JSON.stringify(normalizedQueueForCompare(a)) === JSON.stringify(normalizedQueueForCompare(b));
}
export function configOf(data: UserData) {
  const { version, preferences, profile, organization, lyrics, recommendations } = data;
  return { version, preferences, profile, organization, ...(lyrics !== undefined ? { lyrics } : {}), ...(recommendations !== undefined ? { recommendations } : {}) };
}
export function isUserData(v: unknown): v is UserData {
  if (!record(v) || !keys(v, ['version', 'preferences', 'profile', 'organization', 'queue', 'history', 'lyrics', 'recommendations']) || v.version !== 1 || v.lyrics !== undefined && !isLyricsSettings(v.lyrics) || v.recommendations !== undefined && !isRecommendationProfile(v.recommendations)) return false;
  const p = v.preferences; const art = v.profile; const o = v.organization; const q = v.queue;
  if (!record(p) || !keys(p, ['theme', 'accent', 'sidePanel', 'panelWidth', 'trackColumns', 'panelSections', 'lyricSize', 'lyricDelay', 'reducedMotion', 'shortcuts', 'fadeDurationMs'])
    || !['light', 'dark', 'system'].includes(String(p.theme)) || typeof p.accent !== 'string' || !/^#[0-9a-f]{6}$/i.test(p.accent)
    || !['sidePanel', 'reducedMotion', 'shortcuts'].every((k) => typeof p[k] === 'boolean') || !finite(p.panelWidth, 280, 560)
    || !finite(p.lyricSize, 12, 100) || !finite(p.lyricDelay, -600000, 600000)
    || p.fadeDurationMs !== undefined && !finite(p.fadeDurationMs, 0, 2000)
    || !Array.isArray(p.trackColumns) || p.trackColumns.length !== 4 || !p.trackColumns.every((x) => finite(x, .25, 10))
    || !Array.isArray(p.panelSections) || p.panelSections.length !== 4 || new Set(p.panelSections.map((s) => record(s) ? s.id : null)).size !== 4
    || !p.panelSections.every((s) => record(s) && keys(s, ['id', 'enabled']) && ['cover', 'lyrics', 'details', 'queue'].includes(String(s.id)) && typeof s.enabled === 'boolean')) return false;
  if (!record(art) || !keys(art, ['avatar', 'playlistCovers', 'artistCovers']) || art.avatar !== undefined && !image(art.avatar) || !map(art.playlistCovers, image)
    || art.artistCovers !== undefined && (!record(art.artistCovers) || !map(art.artistCovers, image) || !Object.keys(art.artistCovers).every(id))) return false;
  if (!record(o) || !keys(o, ['activeId', 'defaultId', 'folders', 'placements', 'views', 'order', 'collapsedFolders']) || !optionalId(o.activeId) || !optionalId(o.defaultId)
    || !Array.isArray(o.folders) || o.folders.length > 2000 || !o.folders.every((f) => record(f) && keys(f, ['id', 'name', 'libraryId', 'parentId']) && id(f.id) && text(f.name) && f.name.trim().length && id(f.libraryId) && (f.parentId === null || id(f.parentId)))
    || !map(o.placements, (p) => record(p) && keys(p, ['libraryId', 'folderId']) && id(p.libraryId) && (p.folderId === null || id(p.folderId)))
    || !map(o.views, (v) => ['playlists', 'songs', 'albums'].includes(String(v)))
    || o.order !== undefined && !map(o.order, (v) => Array.isArray(v) && v.length <= 10000 && v.every(text))
    || o.collapsedFolders !== undefined && (!Array.isArray(o.collapsedFolders) || o.collapsedFolders.length > 2000 || !o.collapsedFolders.every(id) || new Set(o.collapsedFolders).size !== o.collapsedFolders.length)) return false;
  const folders = o.folders;
  if (new Set(folders.map((f) => f.id)).size !== folders.length) return false;
  const byId = new Map(folders.map((f) => [f.id, f])); const siblings = new Set<string>();
  if (Array.isArray(o.collapsedFolders) && o.collapsedFolders.some((closed) => !byId.has(closed))) return false;
  for (const f of folders) {
    const nameKey = JSON.stringify([f.libraryId, f.parentId, f.name]); if (siblings.has(nameKey)) return false; siblings.add(nameKey);
    const visited = new Set([f.id]); let parent = f.parentId;
    while (parent !== null) { const target = byId.get(parent); if (!target || target.libraryId !== f.libraryId || visited.has(parent)) return false; visited.add(parent); parent = target.parentId; }
  }
  if (!record(o.placements)) return false;
  for (const p of Object.values(o.placements)) {
    if (!record(p) || p.folderId !== null && (!text(p.folderId) || byId.get(p.folderId)?.libraryId !== p.libraryId)) return false;
  }
  if (q !== null && !isPlayerSnapshot(q)) return false;
  return isHistoryList(v.history);
}
export function isBackup(v: unknown): v is UserBackup {
  return record(v) && keys(v, ['format', 'version', 'owner', 'exportedAt', 'data']) && v.format === 'tooku-user-data' && v.version === 1 && text(v.owner) && finite(v.exportedAt, 0, 1e16) && isUserData(v.data);
}
export function isUserDocument(v: unknown): v is UserDocument {
  return record(v) && keys(v, ['revision', 'updatedAt', 'data']) && Number.isSafeInteger(v.revision) && typeof v.revision === 'number' && v.revision >= 0
    && finite(v.updatedAt, 0, 1e16) && (v.data === null ? v.revision === 0 : isUserData(v.data));
}
