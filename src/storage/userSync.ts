import { create } from 'zustand';
import type { MusicApi } from '../api/client';
import { UserDataError, type UserDataApi } from '../api/userData';
import {
  configOf, isUserData, isUserDocument, mergeHistory, samePlaybackQueue,
  type UserData, type UserDocument, type UserPreferences,
} from '../domain/userData';
import type { HistoryEntry, PlayerSnapshot } from '../domain/models';
import { usePreferences } from '../state/preferences';
import { emptyLibraryProfile, useLibrary } from '../state/library';
import { useProfiles } from '../state/profile';
import { useLyricsProfiles } from '../state/lyrics';
import { useRecommendationProfiles } from '../state/recommendations';
import { defaultRecommendationSettings } from '../domain/recommendations';
import { defaultLyricsSettings } from '../domain/lyrics/types';
import { holdPlaybackSnapshots, onProfileSave, readProfile, writeLocalData } from './local';
import { applySyncedHistory, applySyncedQueue, isPlaybackActive, persistPlaybackNow } from './playbackBridge';
import { isControllingRemote } from './connectBridge';

type SyncStatus = 'local' | 'review' | 'ready' | 'saving' | 'conflict' | 'offline';
interface SyncState { status: SyncStatus; message: string; remote: UserDocument | null; identity: string; }
export const useUserSync = create<SyncState>(() => ({ status: 'local', message: '仅保存在此设备', remote: null, identity: '' }));
interface Cache {
  version: 1; owner: string; base: UserDocument; local: UserData; accepted: boolean; requiresReview?: boolean;
  queueDirty?: boolean; queueEditedAt?: number; historyDirty?: boolean;
}
interface Connection {
  api: MusicApi; client: UserDataApi | null; base: UserDocument; queue: PlayerSnapshot | null; history: HistoryEntry[];
  timer?: ReturnType<typeof setTimeout>; playbackTimer?: ReturnType<typeof setTimeout>;
  stops: (() => void)[]; applying: boolean; busy: boolean; playbackBusy: boolean;
  device: UserPreferences; accepted: boolean; owner: string; requiresReview: boolean;
  pending?: Promise<void>; playbackPending?: Promise<void>;
  queueDirty: boolean; queueEditedAt: number; historyDirty: boolean;
  playbackHeld: boolean; playbackDegraded: boolean; lastPullAt: number;
}
let current: Connection | null = null;
const update = (patch: Partial<SyncState>) => useUserSync.setState(patch);
export const sameData = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const pullCooldownMs = 3000;

function preferences(source: UserPreferences = usePreferences.getState()): UserPreferences {
  const { theme, accent, sidePanel, panelWidth, trackColumns, panelSections, lyricSize, lyricDelay, reducedMotion, shortcuts, fadeDurationMs } = source;
  return { theme, accent, sidePanel, panelWidth, trackColumns, panelSections, lyricSize, lyricDelay, reducedMotion, shortcuts, ...(fadeDurationMs ? { fadeDurationMs } : {}) };
}
function hasAccountData(data: UserData, device: UserPreferences): boolean {
  const organization = data.organization;
  // Discovering the default library and persisting an empty player are automatic startup work.
  // Neither represents local edits that should block a new browser from adopting its account.
  return Boolean(data.profile.avatar || Object.keys(data.profile.playlistCovers).length || Object.keys(data.profile.artistCovers ?? {}).length
    || organization.folders.length || Object.keys(organization.placements).length || organization.activeId
    || Object.keys(organization.views).length || Object.values(organization.order ?? {}).some((items) => items.length)
    || data.queue?.entries.length || data.history.length || data.lyrics && !sameData(data.lyrics, defaultLyricsSettings)
    || data.recommendations && (data.recommendations.batch || !sameData(data.recommendations.settings, defaultRecommendationSettings)) || !sameData(data.preferences, device));
}
function capture(c: Connection): UserData {
  const profile = useProfiles.getState();
  const artistCovers = profile.artistCovers?.[c.api.identity] ?? {};
  return { version: 1, preferences: preferences(), profile: { ...(profile.avatars[c.api.identity] ? { avatar: profile.avatars[c.api.identity] } : {}), playlistCovers: profile.playlistCovers[c.api.identity] ?? {}, ...(Object.keys(artistCovers).length ? { artistCovers } : {}) },
    organization: useLibrary.getState().profiles[c.api.identity] ?? emptyLibraryProfile, queue: c.queue, history: c.history,
    ...(useLyricsProfiles.getState().profiles[c.api.identity] ? { lyrics: useLyricsProfiles.getState().profiles[c.api.identity] } : {}),
    ...(useRecommendationProfiles.getState().profiles[c.api.identity] ? { recommendations: useRecommendationProfiles.getState().profiles[c.api.identity] } : {}) };
}
async function cache(c: Connection) {
  const saved = await writeLocalData(c.api.identity, 'sync', {
    version: 1, owner: c.client?.owner || c.owner, base: c.base, local: capture(c), accepted: c.accepted, requiresReview: c.requiresReview,
    ...(c.queueDirty ? { queueDirty: true, queueEditedAt: c.queueEditedAt } : {}),
    ...(c.historyDirty ? { historyDirty: true } : {}),
  } satisfies Cache);
  if (!saved && current === c) update({ message: '本地同步缓存无法保存，请导出备份；浏览器原有数据仍保留。' });
}
function applyConfigStores(c: Connection, data: UserData) {
  usePreferences.getState().update({ ...data.preferences, fadeDurationMs: data.preferences.fadeDurationMs ?? 0 });
  useProfiles.setState((s) => { const avatars = { ...s.avatars }; if (data.profile.avatar) avatars[c.api.identity] = data.profile.avatar; else delete avatars[c.api.identity]; return { avatars, playlistCovers: { ...s.playlistCovers, [c.api.identity]: data.profile.playlistCovers }, artistCovers: { ...s.artistCovers, [c.api.identity]: data.profile.artistCovers ?? {} } }; });
  useLibrary.getState().change(c.api.identity, () => data.organization);
  useLyricsProfiles.getState().apply(c.api.identity, data.lyrics);
  useRecommendationProfiles.getState().apply(c.api.identity, data.recommendations);
}
async function applyConfig(c: Connection, data: UserData) {
  if (current !== c) return;
  c.applying = true;
  try { applyConfigStores(c, data); } finally { c.applying = false; }
}
async function apply(c: Connection, data: UserData, preservePlayback = false) {
  if (current !== c) return;
  c.applying = true;
  if (preservePlayback && (!sameData(data.queue, c.queue) || !sameData(data.history, c.history))) {
    c.playbackHeld = true;
    holdPlaybackSnapshots(c.api.identity, true);
  }
  try {
    applyConfigStores(c, data);
    c.queue = data.queue; c.history = data.history;
    c.queueDirty = false; c.historyDirty = false;
    const saved = await Promise.all([writeLocalData(c.api.identity, 'queue', data.queue), writeLocalData(c.api.identity, 'history', data.history)]);
    if (saved.some((ok) => !ok)) throw new Error('浏览器缓存无法保存恢复结果，服务器数据仍保留，请恢复存储权限后重新读取。');
  } finally { c.applying = false; }
}
function updateBasePlayback(c: Connection) {
  if (!c.base.data) return;
  c.base = { ...c.base, data: { ...c.base.data, queue: c.queue, history: c.history } };
  if (useUserSync.getState().remote?.revision === c.base.revision) update({ remote: c.base });
}
function changed(c: Connection) {
  if (current !== c || c.applying) return;
  void cache(c); clearTimeout(c.timer);
  if (useUserSync.getState().status === 'ready' || useUserSync.getState().status === 'saving') c.timer = setTimeout(() => { void flush(c); }, 800);
}
function playbackChanged(c: Connection) {
  if (current !== c || c.applying || c.playbackHeld) return;
  void cache(c);
  if (!['ready', 'saving'].includes(useUserSync.getState().status)) return;
  if (c.base.revision === 0) {
    changed(c);
    return;
  }
  clearTimeout(c.playbackTimer);
  c.playbackTimer = setTimeout(() => { void flushPlayback(c); }, 800);
}
function flush(c: Connection): Promise<void> {
  if (c.pending) return c.pending;
  const task = performFlush(c); c.pending = task;
  void task.finally(() => { if (c.pending === task) c.pending = undefined; });
  return task;
}
async function performFlush(c: Connection) {
  if (current !== c || !c.client || c.busy || !['ready', 'saving'].includes(useUserSync.getState().status)) return;
  const data = capture(c);
  const initialSeed = c.base.revision === 0 || !c.base.data;
  if (initialSeed) {
    // An unused second browser must not seed the account with defaults ahead of its original browser.
    if (!hasAccountData(data, c.device)) return;
  } else if (sameData(configOf(data), configOf(c.base.data!))) {
    return;
  }
  if (!isUserData(data)) { c.accepted = false; update({ status: 'offline', message: '本地数据未通过格式或容量检查，请导出备份后检查。' }); await cache(c); return; }
  const sentQueue = c.queue; const sentHistory = c.history;
  c.busy = true; update({ status: 'saving', message: '正在保存…' });
  try {
    const doc = await c.client.write(c.base.revision, data, !initialSeed);
    if (current !== c) return;
    c.base = doc;
    if (initialSeed) {
      if (c.queue === sentQueue) c.queueDirty = false;
      if (sameData(c.history, sentHistory)) c.historyDirty = false;
    } else if (doc.data && !c.playbackHeld) {
      await reconcileRemotePlayback(c, doc.data.queue, doc.data.history, false);
    }
    update({ status: 'ready', remote: c.base, message: c.playbackDegraded ? '播放记录等待联网同步，本地已保留' : '已保存到服务器' });
    await cache(c);
  } catch (error) {
    if (current !== c) return;
    update({ status: error instanceof UserDataError && error.status === 409 ? 'conflict' : 'offline', message: error instanceof Error ? error.message : '同步未完成，本地数据已保留。' });
    c.accepted = false; c.requiresReview = true;
    await cache(c);
  } finally {
    c.busy = false;
    if (current === c && useUserSync.getState().status === 'ready') {
      const latest = capture(c);
      if (c.base.data ? !sameData(configOf(latest), configOf(c.base.data)) : hasAccountData(latest, c.device)) changed(c);
    }
  }
}
function flushPlayback(c: Connection, options?: { keepalive?: boolean }): Promise<void> {
  if (!options?.keepalive && c.playbackPending) return c.playbackPending;
  const task = performFlushPlayback(c, options); c.playbackPending = task;
  void task.finally(() => { if (c.playbackPending === task) c.playbackPending = undefined; });
  return task;
}
async function performFlushPlayback(c: Connection, options?: { keepalive?: boolean }) {
  if (current !== c || !c.client || (!options?.keepalive && c.playbackBusy) || c.playbackHeld || !['ready', 'saving'].includes(useUserSync.getState().status)) return;
  if (!c.queueDirty && !c.historyDirty) return;
  if (c.base.revision === 0 || !c.base.data) { await flush(c); return; }
  const sendingQueue = c.queueDirty ? c.queue : undefined;
  const sendingQueueAgeMs = c.queueDirty ? Math.max(0, Date.now() - c.queueEditedAt) : undefined;
  const sendingHistory = c.historyDirty ? c.history : undefined;
  c.playbackBusy = true;
  try {
    const state = await c.client.syncPlayback({
      ...(sendingQueue !== undefined ? { queue: sendingQueue, queueAgeMs: sendingQueueAgeMs } : {}),
      ...(sendingHistory !== undefined ? { history: sendingHistory } : {}),
    }, options);
    if (current !== c || c.playbackHeld) return;
    c.playbackDegraded = false;
    if (sendingQueue !== undefined && c.queue === sendingQueue) c.queueDirty = false;
    if (sendingHistory !== undefined && sameData(c.history, sendingHistory)) c.historyDirty = false;
    await reconcileRemotePlayback(c, state.queue, state.history, true);
    updateBasePlayback(c);
    if (useUserSync.getState().status === 'ready') update({ message: '已保存到服务器' });
    await cache(c);
  } catch (error) {
    if (current !== c) return;
    c.playbackDegraded = true;
    if (useUserSync.getState().status === 'ready') {
      update({ message: error instanceof UserDataError && error.status === 401 ? '同步会话已失效，请重新连接。' : '播放记录等待联网同步，本地已保留' });
    }
    await cache(c);
  } finally {
    c.playbackBusy = false;
    if (current === c && !c.playbackHeld && !c.playbackDegraded && (c.queueDirty || c.historyDirty) && ['ready', 'saving'].includes(useUserSync.getState().status)) {
      playbackChanged(c);
    }
  }
}
async function reconcileRemotePlayback(c: Connection, remoteQueue: PlayerSnapshot | null, remoteHistory: HistoryEntry[], updateLivePlayer: boolean) {
  if (current !== c || c.playbackHeld) return;
  const mergedHistory = mergeHistory(remoteHistory, c.history);
  if (!sameData(mergedHistory, c.history)) {
    c.history = mergedHistory;
    await writeLocalData(c.api.identity, 'history', mergedHistory);
    if (current !== c || c.playbackHeld) return;
    if (updateLivePlayer) applySyncedHistory(c.api.identity, mergedHistory);
  }
  c.historyDirty = !sameData(mergedHistory, remoteHistory);

  if (!c.queueDirty && remoteQueue !== null) {
    if (!samePlaybackQueue(remoteQueue, c.queue)) {
      if (!updateLivePlayer || (!isPlaybackActive(c.api.identity) && !isControllingRemote(c.api.identity))) {
        if (updateLivePlayer) applySyncedQueue(c.api.identity, remoteQueue);
        c.queue = remoteQueue;
        await writeLocalData(c.api.identity, 'queue', remoteQueue);
      }
    } else if (remoteQueue.updatedAt && remoteQueue.updatedAt !== c.queue?.updatedAt) {
      c.queue = remoteQueue;
    }
  }
}
async function pullPlayback(c: Connection, force = false) {
  if (current !== c || !c.client || c.busy || c.playbackBusy || c.playbackHeld || c.base.revision === 0 || useUserSync.getState().status !== 'ready') return;
  if (!force && !c.playbackDegraded && Date.now() - c.lastPullAt < pullCooldownMs) return;
  c.lastPullAt = Date.now();
  if (c.queueDirty || c.historyDirty) {
    clearTimeout(c.playbackTimer);
    await flushPlayback(c);
    return;
  }
  c.playbackBusy = true;
  try {
    const state = await c.client.readPlayback();
    if (current !== c || c.playbackHeld) return;
    c.playbackDegraded = false;
    await reconcileRemotePlayback(c, state.queue, state.history, true);
    updateBasePlayback(c);
    if (useUserSync.getState().status === 'ready') update({ message: '已保存到服务器' });
    await cache(c);
  } catch {
    if (current === c) c.playbackDegraded = true;
  } finally {
    c.playbackBusy = false;
  }
}
function flushOnBackground(c: Connection) {
  if (current !== c || !c.client || c.playbackHeld) return;
  // Only capture fresh live playback progress when actively playing; never re-stamp an idle/paused tab on close.
  persistPlaybackNow(c.api.identity);
  if (c.queueDirty || c.historyDirty) {
    clearTimeout(c.playbackTimer);
    void flushPlayback(c, { keepalive: true });
  }
}
export async function syncPlaybackNow(force = false) {
  const c = current; if (!c) return;
  await pullPlayback(c, force);
}
export async function prepareUserDataLogout() {
  const c = current; if (!c) return;
  clearTimeout(c.timer); clearTimeout(c.playbackTimer);
  if (c.busy && !c.pending) throw new Error('正在恢复数据，请稍后退出。');
  if (c.pending) await c.pending;
  if (c.playbackPending) await c.playbackPending;
  await flush(c);
  await flushPlayback(c);
  await cache(c);
}
function subscribe(c: Connection) {
  c.stops.push(useRecommendationProfiles.subscribe((s, previous) => { if (s.profiles[c.api.identity] !== previous.profiles[c.api.identity]) changed(c); }));
  c.stops.push(useLyricsProfiles.subscribe((s, previous) => { if (s.profiles[c.api.identity] !== previous.profiles[c.api.identity]) changed(c); }), usePreferences.subscribe(() => changed(c)), useProfiles.subscribe((s, prev) => { if (s.avatars[c.api.identity] !== prev.avatars[c.api.identity] || s.playlistCovers[c.api.identity] !== prev.playlistCovers[c.api.identity] || s.artistCovers?.[c.api.identity] !== prev.artistCovers?.[c.api.identity]) changed(c); }),
    useLibrary.subscribe((s, prev) => { if (s.profiles[c.api.identity] !== prev.profiles[c.api.identity]) changed(c); }),
    onProfileSave((identity, kind, data) => {
      if (identity !== c.api.identity || c.playbackHeld) return;
      if (kind === 'queue' && !Array.isArray(data)) {
        if (samePlaybackQueue(c.queue, data)) return;
        c.queue = data;
        c.queueDirty = true;
        c.queueEditedAt = Date.now();
        playbackChanged(c);
      }
      if (kind === 'history' && Array.isArray(data)) {
        const merged = mergeHistory(data, c.history);
        if (sameData(c.history, merged)) return;
        c.history = merged;
        c.historyDirty = true;
        playbackChanged(c);
      }
    }));
  if (typeof document !== 'undefined') {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushOnBackground(c);
      else if (document.visibilityState === 'visible') void pullPlayback(c);
    };
    document.addEventListener('visibilitychange', onVisibility);
    c.stops.push(() => document.removeEventListener('visibilitychange', onVisibility));
  }
  if (typeof window !== 'undefined') {
    const onPageHide = () => flushOnBackground(c);
    const onFocus = () => { void pullPlayback(c); };
    const onOnline = () => { void pullPlayback(c, true); };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    c.stops.push(() => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
    });
  }
}
async function mergePlaybackOnConnect(c: Connection, remoteDoc: UserDocument, savedBase: UserData | null) {
  if (!remoteDoc.data) return;
  const remoteData = remoteDoc.data;
  const mergedHistory = mergeHistory(remoteData.history, c.history);
  if (!sameData(mergedHistory, c.history)) {
    c.history = mergedHistory;
    await writeLocalData(c.api.identity, 'history', mergedHistory);
    if (current !== c) return;
  }
  c.historyDirty = !sameData(mergedHistory, remoteData.history);

  const localQueueMatchesBase = Boolean(savedBase && samePlaybackQueue(c.queue, savedBase.queue));
  if (samePlaybackQueue(c.queue, remoteData.queue)) {
    c.queue = remoteData.queue;
    c.queueDirty = false;
  } else if (!c.queue || (!c.queueDirty && localQueueMatchesBase)) {
    c.queue = remoteData.queue;
    c.queueDirty = false;
    await writeLocalData(c.api.identity, 'queue', c.queue);
  } else if (!remoteData.queue) {
    c.queueDirty = true;
    c.queueEditedAt = c.queue.updatedAt ?? (c.queueEditedAt || Date.now());
  } else {
    const localTime = c.queue.updatedAt ?? c.queueEditedAt ?? 0;
    const remoteTime = remoteData.queue.updatedAt ?? remoteDoc.updatedAt ?? 0;
    if (localTime > remoteTime) {
      c.queueDirty = true;
      c.queueEditedAt = localTime;
    } else {
      c.queue = remoteData.queue;
      c.queueDirty = false;
      await writeLocalData(c.api.identity, 'queue', c.queue);
    }
  }
  updateBasePlayback(c);
}
export async function connectUserSync(api: MusicApi) {
  disconnectUserSync();
  // Preserve legacy device preferences once, so a different account does not inherit the previous account's appearance.
  const stored = await readProfile<UserPreferences>('device', 'preferences'); const device = stored ?? preferences();
  if (!stored) await writeLocalData('device', 'preferences', device);
  usePreferences.getState().update({ ...device, fadeDurationMs: device.fadeDurationMs ?? 0 });
  const c: Connection = {
    api, client: null, base: { revision: 0, updatedAt: 0, data: null }, queue: null, history: [],
    stops: [], applying: false, busy: false, playbackBusy: false, device, accepted: false, owner: '', requiresReview: false,
    queueDirty: false, queueEditedAt: 0, historyDirty: false, playbackHeld: false, playbackDegraded: false, lastPullAt: 0,
  };
  current = c; update({ status: 'local', message: '仅保存在此设备', remote: null, identity: api.identity });
  const [queue, history, saved] = await Promise.all([readProfile<PlayerSnapshot>(api.identity, 'queue'), readProfile<HistoryEntry[]>(api.identity, 'history'), readProfile<Cache>(api.identity, 'sync')]);
  if (current !== c) return;
  c.queue = queue ?? null; c.history = history ?? [];
  if (saved?.version === 1 && isUserData(saved.local)) {
    usePreferences.getState().update({ ...saved.local.preferences, fadeDurationMs: saved.local.preferences.fadeDurationMs ?? 0 });
    if (isUserDocument(saved.base)) {
      c.base = saved.base; c.owner = saved.owner; c.accepted = saved.accepted; c.requiresReview = saved.requiresReview === true;
      c.queueDirty = saved.queueDirty === true;
      c.queueEditedAt = typeof saved.queueEditedAt === 'number' && Number.isFinite(saved.queueEditedAt) ? saved.queueEditedAt : 0;
      c.historyDirty = saved.historyDirty === true;
    }
  }
  try {
    c.client = await api.userData(); if (current !== c) { c.client?.dispose(); return; }
    if (!c.client) { subscribe(c); return; }
    const remote = await c.client.read(); if (current !== c) return;
    c.base = remote; c.owner = c.client.owner;
    if (saved?.owner && saved.owner !== c.client.owner) c.requiresReview = true;
    const local = capture(c);
    const known = saved?.version === 1 && saved.accepted === true && saved.owner === c.client.owner && isUserData(saved.local) && isUserDocument(saved.base);
    const localConfig = configOf(local);
    const remoteConfig = remote.data ? configOf(remote.data) : null;
    const savedBaseConfig = known && saved.base.data ? configOf(saved.base.data) : null;
    const localIsUnused = !hasAccountData(local, c.device)
      && (!known || !saved.base.data || !hasAccountData(saved.base.data, c.device));
    if (remote.data && sameData(local, remote.data)) {
      c.requiresReview = false; c.queueDirty = false; c.historyDirty = false;
      update({ status: 'ready', remote, message: '已保存到服务器' });
    } else if (remote.data && !c.requiresReview && (sameData(localConfig, remoteConfig) || (known && sameData(localConfig, savedBaseConfig)) || (known && saved.base.revision === remote.revision))) {
      const configChangedLocally = !sameData(localConfig, remoteConfig) && (!known || !sameData(localConfig, savedBaseConfig));
      if (!sameData(localConfig, remoteConfig) && !configChangedLocally) {
        await applyConfig(c, remote.data);
        if (current !== c) return;
      }
      await mergePlaybackOnConnect(c, remote, known ? saved.base.data : null);
      if (current !== c) return;
      update({ status: 'ready', remote: c.base, message: configChangedLocally || c.queueDirty || c.historyDirty ? '本地修改等待保存' : '已读取服务器数据' });
    } else if (!c.requiresReview && (!remote.data || !hasAccountData(remote.data, preferences(usePreferences.getInitialState())))) {
      if (hasAccountData(local, c.device) && !await writeLocalData(api.identity, 'before-import', local)) throw new Error('无法保留迁移前副本，暂未上传。');
      if (current !== c) return;
      update({ status: 'ready', remote, message: '已连接服务器，自动保存用户数据' });
    } else if (!c.requiresReview && localIsUnused && remote.data) {
      if (!await writeLocalData(api.identity, 'before-import', local)) throw new Error('无法保留本地副本，暂未读取账号数据。');
      await apply(c, remote.data);
      if (current !== c) return;
      update({ status: 'ready', remote, message: '已自动读取服务器数据' });
    } else {
      c.requiresReview = true;
      update({ status: 'review', remote, message: '此设备与服务器有不同数据或待核实的保存结果，请在设置中比较。' });
    }
    if (current !== c) return;
    c.accepted = useUserSync.getState().status === 'ready';
    subscribe(c); await cache(c);
    if (useUserSync.getState().status === 'ready') {
      await flush(c);
      if (current === c && useUserSync.getState().status === 'ready' && (c.queueDirty || c.historyDirty)) await flushPlayback(c);
    }
  } catch (error) {
    if (current !== c) return;
    update({ status: 'offline', message: error instanceof Error ? error.message : '同步不可用，本地数据仍保留。' }); subscribe(c);
  }
}
export function disconnectUserSync() {
  const c = current; if (!c) return;
  clearTimeout(c.timer); clearTimeout(c.playbackTimer); for (const stop of c.stops) stop();
  // Capture unsent edits before restoring device preferences. Never discard the legacy storage.
  void cache(c); c.client?.dispose(); current = null;
  holdPlaybackSnapshots(c.api.identity, false);
  usePreferences.getState().update({ ...c.device, fadeDurationMs: c.device.fadeDurationMs ?? 0 });
  update({ status: 'local', message: '仅保存在此设备', remote: null, identity: '' });
}
export function localUserData() { return current ? capture(current) : null; }
export async function refreshUserSync() {
  const c = current; if (!c || c.busy) return;
  if (!c.client) c.client = await c.api.userData();
  if (!c.client || current !== c) return;
  let remote: UserDocument;
  try { remote = await c.client.read(); }
  catch (error) { if (error instanceof UserDataError && error.status === 401) { c.client = await c.api.userData(); if (!c.client) return; remote = await c.client.read(); } else throw error; }
  if (current !== c) return;
  // Unknown write results are resolved by reading; never blindly replay a timed-out request.
  c.base = remote; c.accepted = sameData(capture(c), remote.data);
  c.requiresReview = !c.accepted;
  update({ status: c.accepted ? 'ready' : 'review', remote, message: '已重新读取，请比较后选择。' }); await cache(c);
}
export async function chooseUserData(source: 'local' | 'server', replacement?: UserData) {
  const c = current;
  if (!c) throw new Error('请先登录。');
  if (c.busy) throw new Error('正在保存，请稍后再试。');
  const remote = useUserSync.getState().remote;
  if (!c.client) {
    if (c.api.persistent || c.api.managed) throw new Error('请先重新连接服务器，再恢复备份。');
    if (!replacement || !isUserData(replacement)) throw new Error('备份格式无效。');
    if (!await writeLocalData(c.api.identity, 'before-import', capture(c))) throw new Error('无法保留恢复前副本，已取消恢复。');
    if (current !== c) return;
    await apply(c, replacement, true); if (current !== c) return; await cache(c);
    update({ status: 'local', message: '备份已恢复，队列在下次登录应用。' }); return;
  }
  if (!remote) throw new Error('请先重新读取服务器数据。');
  const data = replacement ?? (source === 'server' ? remote.data : capture(c));
  if (!data || !isUserData(data)) throw new Error('数据格式无效，原数据未修改。');
  clearTimeout(c.timer); clearTimeout(c.playbackTimer); c.busy = true;
  update({ status: 'saving', message: '正在应用所选版本…' });
  try {
    // Serialize explicit imports with autosaves, and retain the displaced local copy first.
    if (!await writeLocalData(c.api.identity, 'before-import', capture(c))) throw new Error('无法保留本地副本，已取消导入。');
    if (current !== c) return;
    if (source === 'server' && !replacement) {
      const latest = await c.client.read(); if (current !== c) return;
      if (latest.revision !== remote.revision) {
        c.base = latest; update({ remote: latest });
        throw new UserDataError('服务器数据已更新，请关闭后重新预览。', 409);
      }
      c.base = latest;
      await apply(c, data, true);
    } else {
      // Commit first: a rejected or unknown restore must not replace the visible local stores.
      const saved = await c.client.write(remote.revision, data, false); if (current !== c) return;
      c.base = saved;
      c.queueDirty = false; c.historyDirty = false;
      if (replacement) await apply(c, data, true);
    }
    if (current !== c) return;
    c.accepted = true; c.requiresReview = false; c.playbackDegraded = false;
    update({ status: 'ready', remote: c.base, message: '已使用所选数据；当前播放保持不变。' });
    await cache(c);
  } catch (error) {
    if (current === c) {
      c.accepted = false; c.requiresReview = true;
      update({ status: error instanceof UserDataError && error.status === 409 ? 'conflict' : 'offline', message: error instanceof Error ? error.message : '操作未完成，本地副本仍保留。' });
      await cache(c);
    }
    throw error;
  } finally {
    c.busy = false;
    if (current === c && useUserSync.getState().status === 'ready') {
      const latest = capture(c);
      if (c.base.data ? !sameData(configOf(latest), configOf(c.base.data)) : hasAccountData(latest, c.device)) changed(c);
    }
  }
}
export async function exportUserBackup(source: 'local' | 'server' | 'account' = 'local') {
  const c = current; if (!c) throw new Error('请先登录。');
  if (source === 'server' && c.client) return c.client.backup();
  if (source === 'account' && c.client) {
    await prepareUserDataLogout();
    if (current !== c) throw new Error('账号已变化，请重新导出。');
    if (useUserSync.getState().status === 'ready' && c.base.data) {
      try { const backup = await c.client.backup(); if (current !== c) throw new Error('账号已变化，请重新导出。'); return backup; }
      catch { if (current !== c) throw new Error('账号已变化，请重新导出。'); update({ message: '服务器备份暂未读取，已导出此设备保留的账号数据。' }); }
    }
  }
  const data = capture(c);
  if (!isUserData(data)) throw new Error('账号数据格式无效，请先修正后导出。');
  const owner = syncOwner(); if (!owner || current !== c) throw new Error('账号已变化，请重新导出。');
  return { format: 'tooku-user-data' as const, version: 1 as const, owner, exportedAt: Date.now(), data };
}
export function syncOwner() { return current ? current.client?.owner || current.owner || `local:${current.api.identity}` : undefined; }
export async function previousUserData() { return current?.client?.revisions() ?? []; }
export async function displacedLocalData() { return current ? readProfile<UserData>(current.api.identity, 'before-import') : undefined; }
