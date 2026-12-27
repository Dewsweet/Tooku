import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  connectQueueSignature,
  extrapolatePlaybackPosition,
  isConnectCommand,
  isConnectPlaybackPatch,
  isConnectPlaybackState,
  isDeviceId,
  isDevicePlatform,
  normalizeDeviceName,
  type ConnectCommand,
  type ConnectDevice,
  type ConnectPlaybackPatch,
  type ConnectPlaybackState,
  type ConnectProgressEvent,
  type ConnectSnapshot,
  type ConnectTransferEvent,
  type DevicePlatform,
} from '../src/domain/connect.ts';
import { DataError } from './store.ts';

interface ClientConnection {
  device: ConnectDevice;
  res: ServerResponse;
}

interface OwnerRoom {
  owner: string;
  clients: Map<string, ClientConnection>;
  activeDeviceId: string | null;
  activeVersion: number;
  lastTransferAt: number;
  lastTransferFromId: string | null;
  playback: ConnectPlaybackState | null;
  queueSignature: string;
  version: number;
}

const maxDevicesPerOwner = 20;

function writeSse(res: ServerResponse, event: string, payload: unknown) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch { /* connection closed; handled by close listener */ }
}

export class ConnectHub {
  #rooms = new Map<string, OwnerRoom>();
  #now: () => number;
  #heartbeat: ReturnType<typeof setInterval>;

  constructor(options: { now?: () => number; heartbeatMs?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#heartbeat = setInterval(() => {
      for (const room of this.#rooms.values()) {
        for (const client of room.clients.values()) {
          if (!client.res.writableEnded && !client.res.destroyed) {
            try { client.res.write('event: ping\ndata: {}\n\n'); } catch { /* ignore */ }
          }
        }
      }
    }, options.heartbeatMs ?? 25000);
    this.#heartbeat.unref();
  }

  #room(owner: string, create = false): OwnerRoom | undefined {
    let room = this.#rooms.get(owner);
    if (!room && create) {
      room = {
        owner,
        clients: new Map(),
        activeDeviceId: null,
        activeVersion: 0,
        lastTransferAt: 0,
        lastTransferFromId: null,
        playback: null,
        queueSignature: '',
        version: 0,
      };
      this.#rooms.set(owner, room);
    }
    return room;
  }

  snapshot(owner: string): ConnectSnapshot {
    const room = this.#rooms.get(owner);
    if (!room) return { owner, activeDeviceId: null, devices: [], playback: null, version: 0 };
    const now = this.#now();
    const devices = [...room.clients.values()]
      .map((entry) => ({ ...entry.device }))
      .sort((a, b) => a.connectedAt - b.connectedAt || a.id.localeCompare(b.id));
    let playback: ConnectPlaybackState | null = null;
    if (room.playback) {
      playback = room.playback.status === 'playing'
        ? { ...room.playback, position: extrapolatePlaybackPosition(room.playback, now), updatedAt: now }
        : { ...room.playback };
    }
    return {
      owner,
      activeDeviceId: room.activeDeviceId,
      devices,
      playback,
      version: room.version,
    };
  }

  #broadcastState(room: OwnerRoom) {
    room.version += 1;
    const state = this.snapshot(room.owner);
    for (const client of room.clients.values()) writeSse(client.res, 'state', state);
    return state;
  }

  #broadcastProgress(room: OwnerRoom, playback: ConnectPlaybackState) {
    room.version += 1;
    const event: ConnectProgressEvent = {
      version: room.version,
      activeDeviceId: room.activeDeviceId,
      queueSignature: room.queueSignature,
      currentId: playback.currentId,
      status: playback.status,
      position: playback.position,
      duration: playback.duration,
      repeat: playback.repeat,
      shuffle: playback.shuffle,
      updatedAt: playback.updatedAt,
    };
    for (const client of room.clients.values()) writeSse(client.res, 'progress', event);
    return event;
  }

  subscribe(owner: string, req: IncomingMessage, res: ServerResponse, params: { deviceId: unknown; name: unknown; platform: unknown }) {
    if (!isDeviceId(params.deviceId)) throw new DataError(400, '设备标识无效。');
    const deviceId = params.deviceId;
    const name = normalizeDeviceName(params.name) ?? '浏览器';
    const platform: DevicePlatform = isDevicePlatform(params.platform) ? params.platform : 'desktop';
    const room = this.#room(owner, true)!;
    const existing = room.clients.get(deviceId);
    if (!existing && room.clients.size >= maxDevicesPerOwner) {
      throw new DataError(429, '当前账号在线设备过多，请关闭部分页面后重试。');
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // Disable Nginx / OpenResty response buffering so remote commands arrive immediately.
    res.setHeader('X-Accel-Buffering', 'no');
    req.socket?.setKeepAlive?.(true, 15000);
    res.setTimeout?.(0);
    res.flushHeaders?.();

    const now = this.#now();
    const record: ClientConnection = {
      device: { id: deviceId, name, platform, connectedAt: existing?.device.connectedAt ?? now, lastSeen: now },
      res,
    };
    if (existing && existing.res !== res) {
      try { existing.res.end(); } catch { /* ignore */ }
    }
    room.clients.set(deviceId, record);

    const cleanup = () => {
      if (room.clients.get(deviceId) !== record) return;
      room.clients.delete(deviceId);
      if (room.activeDeviceId === deviceId) {
        room.activeDeviceId = null;
        if (room.playback && ['playing', 'loading', 'buffering'].includes(room.playback.status)) {
          room.playback = {
            ...room.playback,
            position: extrapolatePlaybackPosition(room.playback, this.#now()),
            status: 'paused',
            updatedAt: this.#now(),
          };
        }
      }
      if (room.clients.size === 0) {
        this.#rooms.delete(owner);
      } else {
        this.#broadcastState(room);
      }
    };
    req.once('close', cleanup);
    res.once('close', cleanup);

    this.#broadcastState(room);
  }

  updateState(owner: string, input: {
    deviceId: unknown;
    name?: unknown;
    platform?: unknown;
    claimActive?: unknown;
    baseVersion?: unknown;
    playback?: unknown;
    playbackPatch?: unknown;
  }): ConnectSnapshot | { synced: boolean; version: number; activeDeviceId: string | null; state?: ConnectSnapshot } {
    if (!isDeviceId(input.deviceId)) throw new DataError(400, '设备标识无效。');
    if (input.claimActive !== undefined && typeof input.claimActive !== 'boolean') throw new DataError(400, '设备状态参数无效。');
    if (input.baseVersion !== undefined && (typeof input.baseVersion !== 'number' || !Number.isSafeInteger(input.baseVersion) || input.baseVersion < 0)) {
      throw new DataError(400, '设备状态版本参数无效。');
    }
    if (input.playback !== undefined && input.playbackPatch !== undefined) throw new DataError(400, '播放状态参数冲突。');
    if (input.playback !== undefined && !isConnectPlaybackState(input.playback)) throw new DataError(400, '播放状态格式无效。');
    if (input.playbackPatch !== undefined && !isConnectPlaybackPatch(input.playbackPatch)) throw new DataError(400, '播放进度格式无效。');
    const room = this.#room(owner);
    if (!room) throw new DataError(409, '当前设备未建立连接。');
    const client = room.clients.get(input.deviceId);
    if (!client) throw new DataError(409, '当前设备未在线。');

    const now = this.#now();
    client.device.lastSeen = now;
    const baseVersion = input.baseVersion as number | undefined;
    let changed = false;

    if (input.name !== undefined) {
      const normalized = normalizeDeviceName(input.name);
      if (!normalized) throw new DataError(400, '设备名称无效，最多 64 个字符。');
      if (client.device.name !== normalized) { client.device.name = normalized; changed = true; }
    }
    if (input.platform !== undefined) {
      if (!isDevicePlatform(input.platform)) throw new DataError(400, '设备类型无效。');
      if (client.device.platform !== input.platform) { client.device.platform = input.platform; changed = true; }
    }

    const playbackStatus = input.playback !== undefined
      ? input.playback.status
      : (input.playbackPatch !== undefined ? input.playbackPatch.status : undefined);
    const wantsActive = input.claimActive === true
      || (room.activeDeviceId === null && playbackStatus !== undefined && ['playing', 'loading', 'buffering'].includes(playbackStatus));
    const isStaleClaim = room.activeDeviceId !== null
      && room.activeDeviceId !== input.deviceId
      && (
        (baseVersion !== undefined && baseVersion < room.activeVersion)
        || (baseVersion === undefined && room.lastTransferFromId === input.deviceId && now - room.lastTransferAt < 3000)
      );

    if (wantsActive && room.activeDeviceId !== input.deviceId && !isStaleClaim) {
      const previous = room.activeDeviceId ? room.clients.get(room.activeDeviceId) : undefined;
      room.activeDeviceId = input.deviceId;
      room.activeVersion = room.version + 1;
      room.lastTransferFromId = null;
      changed = true;
      if (previous) writeSse(previous.res, 'deactivate', { newActiveDeviceId: input.deviceId });
    }

    if (input.playbackPatch !== undefined) {
      const patch = input.playbackPatch as ConnectPlaybackPatch;
      const canPatch = room.activeDeviceId === input.deviceId
        && room.playback !== null
        && room.queueSignature === patch.queueSignature;
      if (!canPatch) {
        const snapshot = changed ? this.#broadcastState(room) : this.snapshot(owner);
        return { synced: false, version: snapshot.version, activeDeviceId: snapshot.activeDeviceId, state: snapshot };
      }
      const nextPlayback: ConnectPlaybackState = {
        ...room.playback!,
        currentId: patch.currentId,
        status: patch.status,
        position: patch.position,
        duration: patch.duration,
        repeat: patch.repeat,
        shuffle: patch.shuffle,
        updatedAt: now,
      };
      room.playback = nextPlayback;
      if (changed) {
        const snapshot = this.#broadcastState(room);
        return { synced: true, version: snapshot.version, activeDeviceId: snapshot.activeDeviceId };
      }
      const event = this.#broadcastProgress(room, nextPlayback);
      return { synced: true, version: event.version, activeDeviceId: event.activeDeviceId };
    }

    if (input.playback !== undefined && (room.activeDeviceId === input.deviceId || room.activeDeviceId === null)) {
      if (room.activeDeviceId === null && input.playback.currentId !== null) {
        room.activeDeviceId = input.deviceId;
        room.activeVersion = room.version + 1;
      }
      room.playback = { ...input.playback, updatedAt: now };
      room.queueSignature = connectQueueSignature(input.playback.entries, input.playback.originalOrder);
      changed = true;
    }

    return changed ? this.#broadcastState(room) : this.snapshot(owner);
  }

  sendCommand(owner: string, input: { deviceId: unknown; targetDeviceId?: unknown; command: unknown }) {
    if (!isDeviceId(input.deviceId)) throw new DataError(400, '设备标识无效。');
    if (input.targetDeviceId !== undefined && !isDeviceId(input.targetDeviceId)) throw new DataError(400, '目标设备无效。');
    if (!isConnectCommand(input.command)) throw new DataError(400, '控制指令无效。');
    const room = this.#room(owner);
    if (!room) throw new DataError(409, '没有在线播放设备。');
    const targetId = (input.targetDeviceId as string | undefined) ?? room.activeDeviceId;
    if (!targetId) throw new DataError(409, '当前没有活跃播放设备。');
    const target = room.clients.get(targetId);
    if (!target) throw new DataError(409, '目标设备当前不在线。');
    const command: ConnectCommand = input.command;
    writeSse(target.res, 'command', { fromDeviceId: input.deviceId, command });
    return { ok: true, targetDeviceId: targetId };
  }

  transfer(owner: string, input: { deviceId: unknown; targetDeviceId: unknown; play?: unknown; playback?: unknown; playbackPatch?: unknown }) {
    if (!isDeviceId(input.deviceId) || !isDeviceId(input.targetDeviceId)) throw new DataError(400, '设备标识无效。');
    if (input.play !== undefined && typeof input.play !== 'boolean') throw new DataError(400, '播放参数无效。');
    if (input.playback !== undefined && input.playbackPatch !== undefined) throw new DataError(400, '播放状态参数冲突。');
    if (input.playback !== undefined && input.playback !== null && !isConnectPlaybackState(input.playback)) throw new DataError(400, '播放状态格式无效。');
    if (input.playbackPatch !== undefined && !isConnectPlaybackPatch(input.playbackPatch)) throw new DataError(400, '播放进度格式无效。');
    const room = this.#room(owner);
    if (!room) throw new DataError(409, '没有在线设备。');
    const target = room.clients.get(input.targetDeviceId);
    if (!target) throw new DataError(409, '目标设备当前不在线。');

    const now = this.#now();
    const previousId = room.activeDeviceId;
    let basePlayback: ConnectPlaybackState | null;
    let useExactPosition = false;
    if (input.playback !== undefined) {
      basePlayback = input.playback as ConnectPlaybackState | null;
      useExactPosition = true;
    } else if (input.playbackPatch !== undefined && room.playback && room.queueSignature === (input.playbackPatch as ConnectPlaybackPatch).queueSignature) {
      const patch = input.playbackPatch as ConnectPlaybackPatch;
      basePlayback = {
        ...room.playback,
        currentId: patch.currentId,
        status: patch.status,
        position: patch.position,
        duration: patch.duration,
        repeat: patch.repeat,
        shuffle: patch.shuffle,
        updatedAt: now,
      };
      useExactPosition = true;
    } else {
      basePlayback = room.playback;
    }

    let nextPlayback: ConnectPlaybackState | null = null;
    let shouldPlay = false;
    if (basePlayback) {
      const extrapolated = useExactPosition ? basePlayback.position : extrapolatePlaybackPosition(basePlayback, now);
      shouldPlay = input.play ?? ['playing', 'loading', 'buffering'].includes(basePlayback.status);
      nextPlayback = {
        ...basePlayback,
        position: extrapolated,
        status: basePlayback.currentId ? (shouldPlay ? 'playing' : 'paused') : 'idle',
        updatedAt: now,
      };
    }

    const transferId = room.version + 1;
    room.activeDeviceId = input.targetDeviceId;
    room.activeVersion = transferId;
    room.lastTransferAt = now;
    room.lastTransferFromId = previousId && previousId !== input.targetDeviceId ? previousId : null;
    room.playback = nextPlayback;
    room.queueSignature = nextPlayback ? connectQueueSignature(nextPlayback.entries, nextPlayback.originalOrder) : '';

    if (previousId && previousId !== input.targetDeviceId) {
      const previous = room.clients.get(previousId);
      if (previous) writeSse(previous.res, 'deactivate', { newActiveDeviceId: input.targetDeviceId });
    }

    const event: ConnectTransferEvent = {
      targetDeviceId: input.targetDeviceId,
      fromDeviceId: input.deviceId,
      play: shouldPlay,
      playback: nextPlayback,
      transferId,
    };
    writeSse(target.res, 'transfer', event);
    const state = this.#broadcastState(room);
    return { ok: true, state, playback: nextPlayback, play: shouldPlay, transferId };
  }

  close() {
    clearInterval(this.#heartbeat);
    for (const room of this.#rooms.values()) {
      for (const client of room.clients.values()) {
        try { client.res.end(); } catch { /* ignore */ }
      }
    }
    this.#rooms.clear();
  }
}
