import { create } from 'zustand';
import type { MusicApi } from '../api/client';
import type { UserDataApi } from '../api/userData';
import {
  isConnectCommand, isConnectSnapshot, isConnectTransferEvent, normalizeDeviceName,
  type ConnectDevice, type ConnectPlaybackState, type ConnectSnapshot, type DevicePlatform,
} from '../domain/connect';
import { createId } from '../domain/ids';
import { defaultDeviceName, detectDevicePlatform, useDisplayPreferences } from '../state/display';
import { useSession } from '../state/session';
import {
  acceptTransferOnPlayer, applyRemoteDisplayToPlayer, captureLocalPlaybackFromPlayer,
  clearRemoteDisplayOnPlayer, deactivateLocalPlayerForRemote, executeRemoteCommandOnPlayer,
  registerConnectTransport,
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
  skipNextSelfTransferAt: number;
  lastVersion: number;
  lastEventAt: number;
  stops: (() => void)[];
}

let activeSession: ConnectSession | null = null;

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
    if (snapshot.playback) applyRemoteDisplayToPlayer(session.api.identity, snapshot.playback, Date.now());
  } else if (snapshot.activeDeviceId === null) {
    clearRemoteDisplayOnPlayer(session.api.identity);
    const local = captureLocalPlaybackFromPlayer(session.api.identity);
    if (local && ['playing', 'loading', 'buffering'].includes(local.status)) {
      schedulePublish(session, local, true);
    } else if (snapshot.playback) {
      applyRemoteDisplayToPlayer(session.api.identity, { ...snapshot.playback, status: snapshot.playback.currentId ? 'paused' : 'idle' }, Date.now());
    }
  } else {
    // This device is the active device.
    clearRemoteDisplayOnPlayer(session.api.identity);
  }
}

function schedulePublish(session: ConnectSession, playback: ConnectPlaybackState, claimActive: boolean) {
  if (activeSession !== session) return;
  const prev = session.pendingPublish;
  session.pendingPublish = { playback, claimActive: claimActive || Boolean(prev?.claimActive) };
  clearTimeout(session.publishTimer);
  const run = async () => {
    if (activeSession !== session || session.publishing || !session.pendingPublish) return;
    const next = session.pendingPublish;
    session.pendingPublish = undefined;
    session.publishing = true;
    try {
      const snapshot = await session.client.updateConnectState({
        deviceId: session.deviceId,
        claimActive: next.claimActive || undefined,
        playback: next.playback,
      });
      if (activeSession === session) applySnapshot(session, snapshot);
    } catch {
      /* transient errors recover on next playback update or SSE reconnect */
    } finally {
      session.publishing = false;
      if (activeSession === session && session.pendingPublish) {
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
  const session: ConnectSession = { api, client, deviceId, source, publishing: false, skipNextSelfTransferAt: 0, lastVersion: 0, lastEventAt: Date.now(), stops: [] };
  activeSession = session;

  const bindSource = (stream: EventSource) => {
    stream.addEventListener('open', () => {
      if (activeSession !== session || session.source !== stream) return;
      session.lastEventAt = Date.now();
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
      deactivateLocalPlayerForRemote(session.api.identity);
    });

    stream.addEventListener('transfer', (event) => {
      if (activeSession !== session || session.source !== stream || !(event instanceof MessageEvent) || typeof event.data !== 'string') return;
      session.lastEventAt = Date.now();
      try {
        const parsed: unknown = JSON.parse(event.data);
        if (!isConnectTransferEvent(parsed) || parsed.targetDeviceId !== session.deviceId) return;
        if (parsed.fromDeviceId === session.deviceId && Date.now() - session.skipNextSelfTransferAt < 5000) {
          session.skipNextSelfTransferAt = 0;
          return;
        }
        acceptTransferOnPlayer(session.api.identity, parsed.playback, parsed.play);
      } catch { /* ignore malformed event */ }
    });

    stream.addEventListener('error', () => {
      if (activeSession !== session || session.source !== stream) return;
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
  try {
    const isSelfSource = state.activeDeviceId === session.deviceId || state.activeDeviceId === null;
    const localPlayback = isSelfSource ? captureLocalPlaybackFromPlayer(session.api.identity) : undefined;
    if (targetDeviceId === session.deviceId) session.skipNextSelfTransferAt = Date.now();
    const result = await session.client.transferConnect({
      deviceId: session.deviceId,
      targetDeviceId,
      ...(localPlayback ? { playback: localPlayback } : {}),
    });
    if (activeSession !== session) return;
    applySnapshot(session, result.state);
    if (targetDeviceId === session.deviceId) {
      acceptTransferOnPlayer(session.api.identity, result.playback, result.play);
    } else if (state.activeDeviceId === session.deviceId) {
      deactivateLocalPlayerForRemote(session.api.identity);
    }
  } catch (error) {
    if (activeSession === session) {
      useSession.getState().notify(error instanceof Error ? error.message : '切换播放设备失败，请稍后重试。');
    }
  } finally {
    if (activeSession === session) useConnect.setState({ busy: false });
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
