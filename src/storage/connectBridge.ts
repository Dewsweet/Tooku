import type { ConnectCommand, ConnectPlaybackState, ConnectProgressEvent } from '../domain/connect';

export interface ConnectPlayerHandlers {
  applyRemoteDisplay(identity: string, playback: ConnectPlaybackState, receivedAt: number): void;
  applyRemoteProgress(identity: string, progress: ConnectProgressEvent, receivedAt: number): void;
  clearRemoteDisplay(identity: string): void;
  executeRemoteCommand(identity: string, command: ConnectCommand): void;
  deactivateForRemote(identity: string): void;
  acceptTransfer(identity: string, playback: ConnectPlaybackState | null, play: boolean): void;
  captureLocalPlayback(identity: string): ConnectPlaybackState | null;
  primeAudioForTransfer(identity: string): void;
}

export interface ConnectTransportHandlers {
  isControllingRemote(identity: string): boolean;
  sendCommand(identity: string, command: ConnectCommand): boolean;
  publishPlayback(identity: string, playback: ConnectPlaybackState, claimActive: boolean): void;
}

let playerHandlers: ConnectPlayerHandlers | null = null;
let transportHandlers: ConnectTransportHandlers | null = null;

export function registerConnectPlayer(handlers: ConnectPlayerHandlers) {
  playerHandlers = handlers;
  return () => { if (playerHandlers === handlers) playerHandlers = null; };
}
export function registerConnectTransport(handlers: ConnectTransportHandlers) {
  transportHandlers = handlers;
  return () => { if (transportHandlers === handlers) transportHandlers = null; };
}

export function isControllingRemote(identity: string) { return transportHandlers?.isControllingRemote(identity) ?? false; }
export function sendConnectCommandFromPlayer(identity: string, command: ConnectCommand) { return transportHandlers?.sendCommand(identity, command) ?? false; }
export function publishPlaybackToConnect(identity: string, playback: ConnectPlaybackState, claimActive: boolean) { transportHandlers?.publishPlayback(identity, playback, claimActive); }

export function applyRemoteDisplayToPlayer(identity: string, playback: ConnectPlaybackState, receivedAt: number) { playerHandlers?.applyRemoteDisplay(identity, playback, receivedAt); }
export function applyRemoteProgressToPlayer(identity: string, progress: ConnectProgressEvent, receivedAt: number) { playerHandlers?.applyRemoteProgress(identity, progress, receivedAt); }
export function clearRemoteDisplayOnPlayer(identity: string) { playerHandlers?.clearRemoteDisplay(identity); }
export function executeRemoteCommandOnPlayer(identity: string, command: ConnectCommand) { playerHandlers?.executeRemoteCommand(identity, command); }
export function deactivateLocalPlayerForRemote(identity: string) { playerHandlers?.deactivateForRemote(identity); }
export function acceptTransferOnPlayer(identity: string, playback: ConnectPlaybackState | null, play: boolean) { playerHandlers?.acceptTransfer(identity, playback, play); }
export function captureLocalPlaybackFromPlayer(identity: string) { return playerHandlers?.captureLocalPlayback(identity) ?? null; }
export function primeAudioForTransferOnPlayer(identity: string) { playerHandlers?.primeAudioForTransfer(identity); }
