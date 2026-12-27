import type { HistoryEntry, PlayerSnapshot } from '../domain/models';

export interface PlaybackSyncBridge {
  isActive(identity: string): boolean;
  persistNow(identity: string): void;
  applyHistory(identity: string, history: HistoryEntry[]): void;
  applyQueue(identity: string, queue: PlayerSnapshot): boolean;
}

let activeBridge: PlaybackSyncBridge | null = null;

export function registerPlaybackBridge(bridge: PlaybackSyncBridge) {
  activeBridge = bridge;
  return () => { if (activeBridge === bridge) activeBridge = null; };
}
export function isPlaybackActive(identity: string) { return activeBridge?.isActive(identity) ?? false; }
export function persistPlaybackNow(identity: string) { activeBridge?.persistNow(identity); }
export function applySyncedHistory(identity: string, history: HistoryEntry[]) { activeBridge?.applyHistory(identity, history); }
export function applySyncedQueue(identity: string, queue: PlayerSnapshot) { return activeBridge?.applyQueue(identity, queue) ?? true; }
