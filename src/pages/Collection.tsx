import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clock3 } from 'lucide-react';
import { AlbumGrid, Empty, PageTitle, QueryState, TrackList, useApi } from '../components/Common';
import { ArtistGrid } from '../components/ArtistGrid';
import { FilterPills } from '../components/FilterPills';
import type { Track } from '../domain/models';
import { useMusicLibrary } from '../state/library';
import { useDisplayPreferences } from '../state/display';
import { usePlayer } from '../features/player/engine';
import { syncPlaybackNow } from '../storage/userSync';

const favoriteFilters = [['songs', '歌曲'], ['albums', '专辑'], ['artists', '歌手']] as const;

export function formatListenedAt(timestamp: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const diff = nowMs - timestamp;
  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`;
  const date = new Date(timestamp);
  const now = new Date(nowMs);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfYesterday = startOfToday - 86400000;
  if (timestamp >= startOfToday) return `今天 ${hh}:${mm}`;
  if (timestamp >= startOfYesterday) return `昨天 ${hh}:${mm}`;
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}月${date.getDate()}日 ${hh}:${mm}`;
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

export function Favorites({ addToPlaylist }: { addToPlaylist: (track: Track) => void }) {
  const api = useApi(); const { libraryId } = useMusicLibrary(); const [tab, setTab] = useState<typeof favoriteFilters[number][0]>('songs');
  const query = useQuery({ queryKey: [api.identity, 'favorites', libraryId], enabled: Boolean(libraryId), queryFn: ({ signal }) => api.favorites(signal, libraryId) }); const data = query.data;
  return <div className="favorites-page">
    <PageTitle title="收藏" />
    <FilterPills label="收藏分类" options={favoriteFilters} value={tab} onChange={setTab} />
    <QueryState pending={query.isPending} error={query.error} retry={() => query.refetch()} />
    {data && <>
      {tab === 'songs' && (data.songs.length ? <TrackList tracks={data.songs} source={{ kind: 'collection', id: 'favorites', libraryId }} addToPlaylist={addToPlaylist} /> : <Empty title="还没有收藏的歌曲" />)}
      {tab === 'albums' && (data.albums.length ? <AlbumGrid albums={data.albums} /> : <Empty title="还没有收藏的专辑" />)}
      {tab === 'artists' && (data.artists.length ? <ArtistGrid artists={data.artists} /> : <Empty title="还没有收藏的歌手" />)}
    </>}
  </div>;
}
export function History({ addToPlaylist }: { addToPlaylist: (track: Track) => void }) {
  const history = usePlayer((s) => s.history);
  const showHistoryTime = useDisplayPreferences((s) => s.showHistoryTime);
  const setShowHistoryTime = useDisplayPreferences((s) => s.setShowHistoryTime);
  useEffect(() => { void syncPlaybackNow(); }, []);
  return <><PageTitle title="最近听过">{history.length > 0 && <button type="button" className={`subtle-button history-time-toggle ${showHistoryTime ? 'is-active' : ''}`} aria-pressed={showHistoryTime} onClick={() => setShowHistoryTime(!showHistoryTime)}><Clock3 size={15} /><span>{showHistoryTime ? '隐藏收听时间' : '显示收听时间'}</span></button>}</PageTitle>{history.length ? <TrackList tracks={history.map((h) => h.track)} source={{ kind: 'collection', id: 'history' }} addToPlaylist={addToPlaylist} trackMeta={showHistoryTime ? (_track, index) => formatListenedAt(history[index]?.listenedAt ?? 0) : undefined} /> : <Empty title="让音乐留下足迹">开始听歌，达到收听阈值后会记录在这里。</Empty>}</>;
}
