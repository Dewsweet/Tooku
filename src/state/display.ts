import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { browserJsonStorage } from '../storage/browserStorage';
import { normalizeDeviceName, type DevicePlatform } from '../domain/connect';

export const baseFontSizes = [13, 14, 16, 18] as const;
export type BaseFontSize = typeof baseFontSizes[number];
export const normalizeBaseFontSize = (value: unknown): BaseFontSize => baseFontSizes.find((size) => size === value) ?? 14;
const systemSans = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", "Yu Gothic", sans-serif';
const systemSerif = 'ui-serif, "Songti SC", "Noto Serif CJK SC", SimSun, "Yu Mincho", "Times New Roman", serif';
export const fontFamilies = [
  { id: 'source-sans', name: '思源黑体', css: `'Tooku Source Han Sans', ${systemSans}` },
  { id: 'source-serif', name: '思源宋体', css: `'Tooku Source Han Serif', ${systemSerif}` },
  { id: 'system-sans', name: '系统黑体', css: systemSans },
  { id: 'system-serif', name: '系统宋体', css: systemSerif },
] as const;
export type FontFamily = typeof fontFamilies[number]['id'];
export const normalizeFontFamily = (value: unknown): FontFamily => fontFamilies.find((font) => font.id === value)?.id ?? 'source-sans';
export const fontFamilyCss = (value: unknown) => fontFamilies.find((font) => font.id === value)?.css ?? fontFamilies[0].css;
export const gridColumnOptions = [3, 4, 5, 6, 8] as const;
const normalizeGridColumns = (value: unknown) => gridColumnOptions.find((count) => count === value) ?? 4;
export const normalizeVolume = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : undefined;
export function normalizeRecentSearches(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const list: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, 80);
    const key = trimmed.toLocaleLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    list.push(trimmed);
    if (list.length >= 8) break;
  }
  return list;
}
export function detectDevicePlatform(): DevicePlatform {
  if (typeof navigator === 'undefined') return 'desktop';
  const ua = navigator.userAgent;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua) ? 'mobile' : 'desktop';
}
export function defaultDeviceName(): string {
  if (typeof navigator === 'undefined') return '浏览器';
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Linux/.test(ua) ? 'Linux'
    : '设备';
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /Chrome\//.test(ua) && !/Chromium/.test(ua) ? 'Chrome'
    : /Firefox\//.test(ua) ? 'Firefox'
    : /Safari\//.test(ua) && !/Chrome\//.test(ua) ? 'Safari'
    : '浏览器';
  return `${os} · ${browser}`;
}
function normalizeGridPreferences(value: unknown) {
  return {
    albums: normalizeGridColumns(value && typeof value === 'object' && 'albums' in value ? value.albums : undefined),
    artists: normalizeGridColumns(value && typeof value === 'object' && 'artists' in value ? value.artists : undefined),
  };
}
interface DisplayPreferences {
  baseFontSize: BaseFontSize; fontFamily: FontFamily;
  gridColumns: { albums: number; artists: number };
  volume?: number;
  deviceName?: string;
  recentSearches: string[];
  showHistoryTime: boolean;
  setBaseFontSize: (value: number) => void; setFontFamily: (value: string) => void;
  setGridColumns: (kind: 'albums' | 'artists', value: number) => void;
  setVolume: (value: number) => void;
  setDeviceName: (value?: string) => void;
  addRecentSearch: (value: string) => void;
  removeRecentSearch: (value: string) => void;
  clearRecentSearches: () => void;
  setShowHistoryTime: (value: boolean) => void;
}
type PersistedDisplayPreferences = Pick<DisplayPreferences, 'baseFontSize' | 'fontFamily' | 'gridColumns' | 'volume' | 'deviceName'> & {
  recentSearches?: string[];
  showHistoryTime?: boolean;
};

// Display and device-only playback preferences follow this browser, outside account sync and backups.
export const useDisplayPreferences = create<DisplayPreferences>()(persist((set) => ({
  baseFontSize: 14,
  fontFamily: 'source-sans',
  gridColumns: { albums: 4, artists: 4 },
  volume: undefined,
  deviceName: undefined,
  recentSearches: [],
  showHistoryTime: true,
  setBaseFontSize: (value) => set({ baseFontSize: normalizeBaseFontSize(value) }),
  setFontFamily: (value) => set({ fontFamily: normalizeFontFamily(value) }),
  setGridColumns: (kind, value) => set((state) => ({ gridColumns: { ...state.gridColumns, [kind]: normalizeGridColumns(value) } })),
  setVolume: (value) => { const normalized = normalizeVolume(value); if (normalized !== undefined) set({ volume: normalized }); },
  setDeviceName: (value) => set({ deviceName: value ? normalizeDeviceName(value) ?? undefined : undefined }),
  addRecentSearch: (value) => {
    const trimmed = value.trim().slice(0, 80);
    if (!trimmed) return;
    set((state) => ({ recentSearches: normalizeRecentSearches([trimmed, ...state.recentSearches]) }));
  },
  removeRecentSearch: (value) => set((state) => ({ recentSearches: state.recentSearches.filter((item) => item !== value) })),
  clearRecentSearches: () => set({ recentSearches: [] }),
  setShowHistoryTime: (value) => set({ showHistoryTime: Boolean(value) }),
}), {
  name: 'tooku-display', version: 1,
  storage: browserJsonStorage<PersistedDisplayPreferences>(),
  partialize: ({ baseFontSize, fontFamily, gridColumns, volume, deviceName, recentSearches, showHistoryTime }) => ({
    baseFontSize, fontFamily, gridColumns,
    ...(volume !== undefined ? { volume } : {}),
    ...(deviceName !== undefined ? { deviceName } : {}),
    ...(recentSearches.length ? { recentSearches } : {}),
    ...(showHistoryTime === false ? { showHistoryTime: false } : {}),
  }),
  merge: (stored, current) => ({ ...current,
    baseFontSize: normalizeBaseFontSize(stored && typeof stored === 'object' && 'baseFontSize' in stored ? stored.baseFontSize : undefined),
    fontFamily: normalizeFontFamily(stored && typeof stored === 'object' && 'fontFamily' in stored ? stored.fontFamily : undefined),
    gridColumns: normalizeGridPreferences(stored && typeof stored === 'object' && 'gridColumns' in stored ? stored.gridColumns : undefined),
    volume: normalizeVolume(stored && typeof stored === 'object' && 'volume' in stored ? stored.volume : undefined),
    deviceName: stored && typeof stored === 'object' && 'deviceName' in stored ? normalizeDeviceName(stored.deviceName) ?? undefined : undefined,
    recentSearches: normalizeRecentSearches(stored && typeof stored === 'object' && 'recentSearches' in stored ? stored.recentSearches : undefined),
    showHistoryTime: !(stored && typeof stored === 'object' && 'showHistoryTime' in stored && stored.showHistoryTime === false),
  }),
}));
