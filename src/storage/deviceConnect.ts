import { create } from 'zustand';
import type { MusicApi } from '../api/client';
import type { UserDataApi } from '../api/userData';
import {
  connectQueueSignature, isConnectCommand, isConnectProgressEvent, isConnectSnapshot, isConnectTransferEvent, normalizeDeviceName,
  type ConnectDevice, type ConnectPlaybackPatch, type ConnectPlaybackState, type ConnectProgressEvent, type ConnectSnapshot, type DevicePlatform,
} from '../domain/connect';
import { createId } from '../domain/ids';
import { defaultDeviceName, detectDevicePlatform, useDisplayPreferences } from '../state/display';
import { useSession } from '../state/session';
import {
  acceptTransferOnPlayer, applyRemoteDisplayToPlayer, applyRemoteProgressToPlayer, captureLocalPlaybackFromPlayer,
  clearRemoteDisplayOnPlayer, deactivateLocalPlayerForRemote, executeRemoteCommandOnPlayer,
  primeAudioForTransferOnPlayer, registerConnectTransport,
} from './connectBridge';

export interface ConnectUiState {
  connected: boolean;
  deviceId: string;
  deviceName: string;
  platform: DevicePlatform;
  activeDeviceId: string | null;
  devices: ConnectDevice[];
  busy: boolean;
}

function resolveTabDeviceId(): string {
  try {
    const saved = sessionStorage.getItem('tooku-device-id');
    if (saved && /^[\w-]{1,64}$/.test(saved)) return saved;
    const generated = createId();
    sessionStorage.setItem('tooku-device-id', generated);
    return generated;
  } catch {
    return createId();
  }
}

function currentDeviceName() {
  return useDisplayPreferences.getState().deviceName || defaultDeviceName();
}

const initialDeviceId = resolveTabDeviceId();
const initialPlatform = detectDevicePlatform();

export const useConnect = create<ConnectUiState>(() => ({
  connected: false,
  deviceId: initialDeviceId,
  deviceName: currentDeviceName(),
  platform: initialPlatform,
  activeDeviceId: null,
  devices: [],
  busy: false,
}));

interface ConnectSession {
  api: MusicApi;
  client: UserDataApi;
  deviceId: string;
  source: EventSource;
  pendingPublish?: { playback: ConnectPlaybackState; claimActive: boolean };
  publishTimer?: ReturnType<typeof setTimeout>;
  publishing: boolean;
  transferringAway: boolean;
  skipNextSelfTransferAt: number;
  lastAppliedTransferId: number;
  lastVersion: number;
  lastEventAt: number;
  syncedQueueSignature: string;
  lastBlockedNoticeKey: string;
  stops: (() => void)[];
}

let activeSession: ConnectSession | null = null;

function cancelPendingPublish(session: ConnectSession) {
  session.pendingPublish = undefined;
  clearTimeout(session.publishTimer);
  session.publishTimer = undefined;
}

function toPlaybackPatch(playback: ConnectPlaybackState, queueSignature: string): ConnectPlaybackPatch {
  return {
    queueSignature,
    currentId: playback.currentId,
    status: playback.status,
    position: playback.position,
    duration: playback.duration,
    repeat: playback.repeat,
    shuffle: playback.shuffle,
    updatedAt: playback.updatedAt,
  };
}

function notifyRemoteBlockedOnce(session: ConnectSession, activeDeviceId: string | null, currentId: string | null) {
  const key = `${activeDeviceId ?? ''}:${currentId ?? ''}`;
  if (session.lastBlockedNoticeKey === key) return;
  session.lastBlockedNoticeKey = key;
  const target = useConnect.getState().devices.find((d) => d.id === activeDeviceId);
  useSession.getState().notify(target ? `${target.name} 被浏览器限制自动播放，请在该设备上点一次播放。` : '目标设备被浏览器限制自动播放，请在该设备上点一次播放。');
}

function applySnapshot(session: ConnectSession, snapshot: ConnectSnapshot) {
  if (activeSession !== session || snapshot.version < session.lastVersion) return;
  session.lastVersion = snapshot.version;
  const selfId = session.deviceId;
  const isRemoteActive = snapshot.activeDeviceId !== null && snapshot.activeDeviceId !== selfId;
  useConnect.setState({
    connected: true,
    activeDeviceId: snapshot.activeDeviceId,
    devices: snapshot.devices,
  });

  if (isRemoteActive) {
    cancelPendingPublish(session);
    session.syncedQueueSignature = '';
    if (snapshot.playback) {
      applyRemoteDisplayToPlayer(session.api.identity, snapshot.playback, Date.now());
      if (snapshot.playback.status === 'blocked') notifyRemoteBlockedOnce(session, snapshot.activeDeviceId, snapshot.playback.currentId);
      else session.lastBlockedNoticeKey = '';
    }
  } else if (snapshot.activeDeviceId === null) {
    session.syncedQueueSignature = '';
    session.lastBlockedNoticeKey = '';
    clearRemoteDisplayOnPlayer(session.api.identity);
    const local = captureLocalPlaybackFromPlayer(session.api.identity);
    if (local && ['playing', 'loading', 'buffering'].includes(local.status)) {
      schedulePublish(session, local, true);
    } else if (snapshot.playback) {
      applyRemoteDisplayToPlayer(session.api.identity, { ...snapshot.playback, status: snapshot.playback.currentId ? 'paused' : 'idle' }, Date.now());
    }
  } else {
    // This device is the active device.
    session.lastBlockedNoticeKey = '';
    session.syncedQueueSignature = snapshot.playback
      ? connectQueueSignature(snapshot.playback.entries, snapshot.playback.originalOrder)
      : '';
    clearRemoteDisplayOnPlayer(session.api.identity);
  }
}

function applyProgress(session: ConnectSession, progress: ConnectProgressEvent) {
  if (activeSession !== session || progress.version <= session.lastVersion) return;
  session.lastVersion = progress.version;
  const selfId = session.deviceId;
  if (progress.activeDeviceId !== null && progress.activeDeviceId !== selfId) {
    applyRemoteProgressToPlayer(session.api.identity, progress, Date.now());
    if (progress.status === 'blocked') notifyRemoteBlockedOnce(session, progress.activeDeviceId, progress.currentId);
    else session.lastBlockedNoticeKey = '';
  }
}

function schedulePublish(session: ConnectSession, playback: ConnectPlaybackState, claimActive: boolean) {
  if (activeSession !== session || session.transferringAway) return;
  const prev = session.pendingPublish;
  session.pendingPublish = { playback, claimActive: claimActive || Boolean(prev?.claimActive) };
  clearTimeout(session.publishTimer);
  const run = async () => {
    if (activeSession !== session || session.publishing || session.transferringAway || !session.pendingPublish) return;
    const next = session.pendingPublish;
    session.pendingPublish = undefined;
    session.publishing = true;
    try {
      const signature = connectQueueSignature(next.playback.entries, next.playback.originalOrder);
      const canPatch = !next.claimActive
        && session.syncedQueueSignature === signature
        && useConnect.getState().activeDeviceId === session.deviceId;
      if (canPatch) {
        const res = await session.client.updateConnectProgress({
          deviceId: session.deviceId,
          baseVersion: session.lastVersion,
          playbackPatch: toPlaybackPatch(next.playback, signature),
        });
        if (activeSession !== session) return;
        if (res.synced) {
          session.lastVersion = Math.max(session.lastVersion, res.version);
        } else {
          session.syncedQueueSignature = '';
          applySnapshot(session, res.state);
          if (res.activeDeviceId === session.deviceId && !session.pendingPublish) {
            session.pendingPublish = { playback: next.playback, claimActive: false };
          }
        }
      } else {
        const snapshot = await session.client.updateConnectState({
          deviceId: session.deviceId,
          claimActive: next.claimActive || undefined,
          baseVersion: session.lastVersion,
          playback: next.playback,
        });
        if (activeSession === session) applySnapshot(session, snapshot);
      }
    } catch {
      /* transient errors recover on next playback update or SSE reconnect */
    } finally {
      session.publishing = false;
      if (activeSession === session && !session.transferringAway && session.pendingPublish) {
        session.publishTimer = setTimeout(() => { void run(); }, 150);
      }
    }
  };
  if (claimActive) void run();
  else session.publishTimer = setTimeout(() => { void run(); }, 120);
}

registerConnectTransport({
  isControllingRemote(identity) {
    const session = activeSession;
    if (!session || session.api.identity !== identity) return false;
    const state = useConnect.getState();
    return state.connected && state.activeDeviceId !== null && state.activeDeviceId !== session.deviceId;
  },
  sendCommand(identity, command) {
    const session = activeSession;
    if (!session || session.api.identity !== identity) return false;
    const state = useConnect.getState();
    if (!state.connected || !state.activeDeviceId || state.activeDeviceId === session.deviceId) return false;
    void session.client.sendConnectCommand({
      deviceId: session.deviceId,
      targetDeviceId: state.activeDeviceId,
      command,
    }).catch((error) => {
      if (activeSession === session) {
        useSession.getState().notify(error instanceof Error ? error.message : '控制活跃设备失败，请检查设备是否在线。');
      }
    });
    return true;
  },
  publishPlayback(identity, playback, claimActive) {
    const session = activeSession;
    if (!session || session.api.identity !== identity || !useConnect.getState().connected) return;
    const state = useConnect.getState();
    if (!claimActive && state.activeDeviceId !== null && state.activeDeviceId !== session.deviceId) return;
    schedulePublish(session, playback, claimActive);
  },
});

export async function connectDeviceSession(api: MusicApi) {
  disconnectDeviceSession();
  if ((!api.persistent && !api.managed) || typeof EventSource === 'undefined') return;
  let client: UserDataApi | null;
  try { client = await api.userData(); } catch { return; }
  if (!client) return;

  const deviceId = useConnect.getState().deviceId || resolveTabDeviceId();
  const deviceName = currentDeviceName();
  const platform = detectDevicePlatform();
  useConnect.setState({ deviceId, deviceName, platform, connected: false, activeDeviceId: null, devices: [], busy: false });

  const source = new EventSource(client.connectEventsUrl(deviceId, deviceName, platform));
  const session: ConnectSession = {
    api, client, deviceId, source, publishing: false, transferringAway: false,
    skipNextSelfTransferAt: 0, lastAppliedTransferId: 0, lastVersion: 0,
    lastEventAt: Date.now(), syncedQueueSignature: '', lastBlockedNoticeKey: '', stops: [],
  };
  activeSession = session;

  const bindSource = (stream: EventSource) => {
    stream.addEventListener('open', () => {
      if (activeSession !== session || session.source !== stream) return;
      session.lastEventAt = Date.now();
      session.lastVersion = 0;
      session.lastAppliedTransferId = 0;
      session.syncedQueueSignature = '';
    });
    stream.addEventListener('ping', () => {
      if (activeSession !== session || session.source !== stream) return;
      session.lastEventAt = Date.now();
    });

    stream.addEventListener('state', (event) => {
      if (activeSession !== session || session.source !== stream || !(event instanceof MessageEvent) || typeof event.data !== 'string') return;
      session.lastEventAt = Date.now();
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (isConnectSnapshot(parsed)) applySnapshot(session, parsed);
      } catch { /* ignore malformed event */ }
    });

    stream.addEventListener('progress', (event) => {
      if (activeSession !== session || session.source !== stream || !(event instanceof MessageEvent) || typeof event.data !== 'string') return;
      session.lastEventAt = Date.now();
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (isConnectProgressEvent(parsed)) applyProgress(session, parsed);
      } catch { /* ignore malformed event */ }
    });

    stream.addEventListener('command', (event) => {
      if (activeSession !== session || session.source !== stream || !(event instanceof MessageEvent) || typeof event.data !== 'string') return;
      session.lastEventAt = Date.now();
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (parsed && typeof parsed === 'object' && 'command' in parsed && isConnectCommand(parsed.command)) {
          executeRemoteCommandOnPlayer(session.api.identity, parsed.command);
        }
      } catch { /* ignore malformed event */ }
    });

    stream.addEventListener('deactivate', () => {
      if (activeSession !== session || session.source !== stream) return;
      session.lastEventAt = Date.now();
      cancelPendingPublish(session);
      session.syncedQueueSignature = '';
      deactivateLocalPlayerForRemote(session.api.identity);
    });

    stream.addEventListener('transfer', (event) => {
      if (activeSession !== session || session.source !== stream || !(event instanceof MessageEvent) || typeof event.data !== 'string') return;
      session.lastEventAt = Date.now();
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (!isConnectTransferEvent(parsed) || parsed.targetDeviceId !== session.deviceId) return;
        if (parsed.transferId !== undefined && parsed.transferId <= session.lastAppliedTransferId) return;
        if (parsed.transferId === undefined && parsed.fromDeviceId === session.deviceId && Date.now() - session.skipNextSelfTransferAt < 5000) {
          session.skipNextSelfTransferAt = 0;
          return;
        }
        if (parsed.transferId !== undefined) session.lastAppliedTransferId = parsed.transferId;
        session.syncedQueueSignature = parsed.playback
          ? connectQueueSignature(parsed.playback.entries, parsed.playback.originalOrder)
          : '';
        acceptTransferOnPlayer(session.api.identity, parsed.playback, parsed.play);
      } catch { /* ignore malformed event */ }
    });

    stream.addEventListener('error', () => {
      if (activeSession !== session || session.source !== stream) return;
      session.syncedQueueSignature = '';
      if (stream.readyState === EventSource.CLOSED) {
        useConnect.setState({ connected: false, activeDeviceId: null, devices: [] });
        clearRemoteDisplayOnPlayer(session.api.identity);
      } else {
        useConnect.setState({ connected: false });
      }
    });
  };

  bindSource(source);

  const ensureAlive = (force = false) => {
    if (activeSession !== session) return;
    const stale = Date.now() - session.lastEventAt > 35000;
    if (!force && session.source.readyState === EventSource.OPEN && !stale && useConnect.getState().connected) return;
    session.source.close();
    session.lastVersion = 0;
    session.lastAppliedTransferId = 0;
    session.syncedQueueSignature = '';
    session.lastEventAt = Date.now();
    const next = new EventSource(session.client.connectEventsUrl(session.deviceId, currentDeviceName(), detectDevicePlatform()));
    session.source = next;
    bindSource(next);
  };

  if (typeof document !== 'undefined') {
    const onVisibility = () => { if (document.visibilityState === 'visible') ensureAlive(false); };
    document.addEventListener('visibilitychange', onVisibility);
    session.stops.push(() => document.removeEventListener('visibilitychange', onVisibility));
  }
  if (typeof window !== 'undefined') {
    const onOnline = () => ensureAlive(true);
    window.addEventListener('online', onOnline);
    session.stops.push(() => window.removeEventListener('online', onOnline));
  }
}

export function disconnectDeviceSession() {
  const session = activeSession;
  if (!session) return;
  activeSession = null;
  clearTimeout(session.publishTimer);
  for (const stop of session.stops) stop();
  session.source.close();
  clearRemoteDisplayOnPlayer(session.api.identity);
  useConnect.setState({ connected: false, activeDeviceId: null, devices: [], busy: false });
}

export async function transferPlaybackTo(targetDeviceId: string) {
  const session = activeSession;
  if (!session) return;
  const state = useConnect.getState();
  if (!state.connected || state.busy) return;
  useConnect.setState({ busy: true });
  const transferringToSelf = targetDeviceId === session.deviceId;
  const isSelfSource = state.activeDeviceId === session.deviceId || state.activeDeviceId === null;
  const transferringAway = !transferringToSelf && state.activeDeviceId === session.deviceId;
  if (transferringToSelf) {
    // Synchronously unlock the audio element within the user click gesture before WAN round-trips.
    primeAudioForTransferOnPlayer(session.api.identity);
    session.skipNextSelfTransferAt = Date.now();
  }
  if (transferringAway) {
    cancelPendingPublish(session);
    session.transferringAway = true;
  }
  try {
    const localPlayback = isSelfSource ? captureLocalPlaybackFromPlayer(session.api.identity) : undefined;
    let payload: { deviceId: string; targetDeviceId: string; playback?: ConnectPlaybackState; playbackPatch?: ConnectPlaybackPatch } = {
      deviceId: session.deviceId,
      targetDeviceId,
    };
    if (localPlayback) {
      const signature = connectQueueSignature(localPlayback.entries, localPlayback.originalOrder);
      if (session.syncedQueueSignature === signature && state.activeDeviceId === session.deviceId) {
        payload = { ...payload, playbackPatch: toPlaybackPatch(localPlayback, signature) };
      } else {
        payload = { ...payload, playback: localPlayback };
      }
    }
    const result = await session.client.transferConnect(payload);
    if (activeSession !== session) return;
    if (transferringAway) {
      // Stop local audio BEFORE applySnapshot so pause() never clobbers the incoming remote 'playing' status.
      session.syncedQueueSignature = '';
      deactivateLocalPlayerForRemote(session.api.identity);
    }
    applySnapshot(session, result.state);
    if (transferringToSelf) {
      const alreadyApplied = result.transferId !== undefined && result.transferId <= session.lastAppliedTransferId;
      if (!alreadyApplied) {
        if (result.transferId !== undefined) session.lastAppliedTransferId = result.transferId;
        acceptTransferOnPlayer(session.api.identity, result.playback, result.play);
      }
    }
  } catch (error) {
    if (activeSession === session) {
      useSession.getState().notify(error instanceof Error ? error.message : '切换播放设备失败，请稍后重试。');
    }
  } finally {
    if (activeSession === session) {
      session.transferringAway = false;
      useConnect.setState({ busy: false });
    }
  }
}

export async function renameCurrentDevice(raw: string) {
  const normalized = normalizeDeviceName(raw);
  if (!normalized) throw new Error('设备名称不能为空，且最多 64 个字符。');
  useDisplayPreferences.getState().setDeviceName(normalized);
  useConnect.setState({ deviceName: normalized });
  const session = activeSession;
  if (session && useConnect.getState().connected) {
    const snapshot = await session.client.updateConnectState({ deviceId: session.deviceId, name: normalized });
    if (activeSession === session) applySnapshot(session, snapshot);
  }
}
