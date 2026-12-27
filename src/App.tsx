import { mobileLayoutQuery, useMediaQuery } from './components/useMediaQuery';
import { MobileQueueSheet } from './features/player/MobileQueueSheet';
import { MobileConnectSheet } from './features/player/ConnectDevices';
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { NavLink, Route, Routes, useNavigate, useLocation, Navigate } from 'react-router-dom';
import { Disc3, Mic2, Heart, Clock3, X, Sparkles } from 'lucide-react';
import { queryClient, useSession, errorMessage } from './state/session';
import { panelWidthCss, resolveTheme, usePreferences } from './state/preferences';
import { fontFamilyCss, normalizeBaseFontSize, useDisplayPreferences } from './state/display';
import { player, usePlayer } from './features/player/engine';
import { Login } from './pages/Login';
import { PlayerBar } from './features/player/PlayerUI';
import { IconButton } from './components/Common';
import type { Track } from './domain/models';
import { clearProfile } from './storage/local';
import { disconnectUserSync, prepareUserDataLogout } from './storage/userSync';
import { disconnectDeviceSession } from './storage/deviceConnect';
import { useMusicLibrary } from './state/library';
import { PlaylistTree } from './features/library/Organization';
import { NowPlayingPanel } from './features/player/NowPlayingPanel';
import { WorkspaceHeader } from './components/WorkspaceHeader';
import { Home } from './pages/Home';
import { ApiError } from './api/client';
import { PanelResizeHandle } from './features/player/PanelResizeHandle';
import { ContentScrollbar } from './components/ContentScrollbar';
import { ScrollArea } from './components/ScrollArea';
import { loadSavedRecommendationCredentials } from './state/recommendations';

const Settings = lazy(() => import('./pages/Settings').then((module) => ({ default: module.Settings })));
const Recommendations = lazy(() => import('./features/recommendations/Recommendations').then((module) => ({ default: module.Recommendations })));
const LyricsPlayer = lazy(() => import('./features/player/ExpandedPlayer').then((module) => ({ default: module.LyricsPlayer })));
const Search = lazy(() => import('./pages/Search').then((module) => ({ default: module.Search })));
const Albums = lazy(() => import('./pages/Library').then((module) => ({ default: module.Albums })));
const AlbumDetail = lazy(() => import('./pages/Library').then((module) => ({ default: module.AlbumDetail })));
const Artists = lazy(() => import('./pages/Library').then((module) => ({ default: module.Artists })));
const ArtistDetail = lazy(() => import('./pages/Library').then((module) => ({ default: module.ArtistDetail })));
const Favorites = lazy(() => import('./pages/Collection').then((module) => ({ default: module.Favorites })));
const History = lazy(() => import('./pages/Collection').then((module) => ({ default: module.History })));
const Playlists = lazy(() => import('./pages/Playlists').then((module) => ({ default: module.Playlists })));
const PlaylistDetail = lazy(() => import('./pages/Playlists').then((module) => ({ default: module.PlaylistDetail })));
const AddToPlaylist = lazy(() => import('./pages/Playlists').then((module) => ({ default: module.AddToPlaylist })));

const navigation = [
  { to: '/albums', name: '专辑', icon: Disc3 }, { to: '/artists', name: '歌手', icon: Mic2 },
  { to: '/favorites', name: '收藏', icon: Heart }, { to: '/history', name: '最近在听', icon: Clock3 },
  { to: '/recommendations', name: '为你推荐', icon: Sparkles },
];
export default function App() {
  const baseFontSize = useDisplayPreferences((s) => s.baseFontSize);
  const fontFamily = useDisplayPreferences((s) => s.fontFamily);
  useEffect(() => { document.documentElement.style.setProperty('--ui-font-scale', String(normalizeBaseFontSize(baseFontSize) / 14)); }, [baseFontSize]);
  useEffect(() => { document.documentElement.style.setProperty('--ui-font-family', fontFamilyCss(fontFamily)); }, [fontFamily]);
  const api = useSession((s) => s.api); const notice = useSession((s) => s.notice); const prefs = usePreferences(); const navigate = useNavigate();
  const [panelMode, setPanelMode] = useState<'none' | 'queue' | 'devices'>('none'); const [lyrics, setLyrics] = useState(false); const [adding, setAdding] = useState<Track | null>(null); const [menu, setMenu] = useState(false);
  const panelTrigger = useRef<HTMLElement | null>(null);
  const previousVolume = useRef(0.7);
  const leaving = useRef(false);
  const mobile = useMediaQuery(mobileLayoutQuery);
  useEffect(() => { setPanelMode('none'); setPanelOverlay(false); }, [mobile]);
  useEffect(() => { if (!menu || !mobile) return; const handle = (event: KeyboardEvent) => { if (event.key === 'Escape') { setMenu(false); document.getElementById('tooku-menu-toggle')?.focus(); } }; window.addEventListener('keydown', handle); return () => window.removeEventListener('keydown', handle); }, [menu, mobile]);
  const currentId = usePlayer((s) => s.currentId); const library = useMusicLibrary();
  const [compactPanel, setCompactPanel] = useState(() => window.matchMedia('(max-width: 1199px)').matches); const [panelOverlay, setPanelOverlay] = useState(false);
  useEffect(() => { const media = window.matchMedia('(max-width: 1199px)'); const change = () => { setCompactPanel(media.matches); setPanelOverlay(false); }; media.addEventListener('change', change); return () => media.removeEventListener('change', change); }, []);
  const panelVisible = !mobile && (compactPanel ? panelOverlay : prefs.sidePanel);
  useEffect(() => { if (!panelOverlay && panelMode === 'none') return; const close = (event: KeyboardEvent) => { if (event.key === 'Escape' && !document.querySelector('dialog[open]')) { if (panelMode !== 'none') setPanelMode('none'); else { setPanelOverlay(false); document.getElementById('tooku-panel-toggle')?.focus(); } } }; window.addEventListener('keydown', close); return () => window.removeEventListener('keydown', close); }, [panelOverlay, panelMode]);
  const location = useLocation(); const contentRef = useRef<HTMLElement>(null);
  useEffect(() => { if (contentRef.current) contentRef.current.scrollTop = 0; setPanelOverlay(false); setMenu(false); }, [location.pathname, location.search, library.libraryId]);
  useEffect(() => { if (api && !player.connectedTo(api)) void player.attach(api); }, [api]);
  useEffect(() => { if (api) void loadSavedRecommendationCredentials(api).catch(() => useSession.getState().api === api && useSession.getState().notify('服务密钥状态暂未读取，可在音乐推荐设置中重新读取。')); }, [api]);
  useLayoutEffect(() => {
    const applyTheme = () => { document.documentElement.dataset.theme = api ? resolveTheme(prefs.theme) : 'light'; };
    applyTheme();
    document.documentElement.style.setProperty('--accent-base', api ? (/^#[0-9a-f]{6}$/i.test(prefs.accent ?? '') ? prefs.accent : '#c83e55') : '#24252b');
    document.documentElement.dataset.motion = prefs.reducedMotion ? 'reduced' : 'full';
    if (!api || prefs.theme !== 'system') return;
    const media = window.matchMedia?.('(prefers-color-scheme: dark)');
    if (!media) return;
    media.addEventListener('change', applyTheme);
    return () => media.removeEventListener('change', applyTheme);
  }, [api, prefs.theme, prefs.accent, prefs.reducedMotion]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => useSession.getState().notify(''), 9000); return () => clearTimeout(timer); }, [notice]);
  const logout = async (clear = true) => {
    if (!api || leaving.current) return;
    leaving.current = true;
    try { player.persist(); await prepareUserDataLogout(); await api.logout(); }
    catch (error) { useSession.getState().notify(errorMessage(error)); leaving.current = false; return; }
    player.persist(); player.logout(); disconnectDeviceSession(); disconnectUserSync(); queryClient.cancelQueries(); api.dispose(); queryClient.clear(); useSession.getState().setSession(null);
    if (clear) clearProfile(api.identity).catch(() => useSession.getState().notify('本机快照未能清除，请检查浏览器存储。'));
    setPanelMode('none'); setLyrics(false); setAdding(null); setMenu(false); setPanelOverlay(false); navigate('/');
    leaving.current = false;
  };
  useEffect(() => {
    if (!api) return;
    return queryClient.getQueryCache().subscribe((event) => {
      if (event.type === 'updated' && event.query.state.error instanceof ApiError && event.query.state.error.code === 40) {
        player.persist(); player.logout(); disconnectDeviceSession(); disconnectUserSync(); void api.logout().catch(() => {}); api.dispose(); queryClient.cancelQueries(); queryClient.clear();
        useSession.getState().setSession(null); useSession.getState().notify('认证已失效，请重新连接。');
      }
    });
  }, [api]);
  useEffect(() => {
    if (!api || !prefs.shortcuts) return;
    const handle = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.target instanceof HTMLElement && (e.target.matches('input, textarea, select, [contenteditable="true"]') || e.target.closest('[contenteditable="true"]'))) return;
      const openDialogs = document.querySelectorAll('dialog[open]');
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && key === 'k' && openDialogs.length === 0) {
        e.preventDefault();
        navigate('/search');
        const input = document.getElementById('tooku-search-input');
        if (input instanceof HTMLInputElement) { input.focus(); input.select(); }
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.target instanceof HTMLElement && e.target.closest('button, a, [role="separator"], [role="scrollbar"], .room-lyrics-lines')) return;
      if (key === 'l') {
        const onlyPlayerOpen = lyrics && openDialogs.length === 1 && openDialogs[0].classList.contains('modal-player');
        if (openDialogs.length === 0 && usePlayer.getState().currentId) { e.preventDefault(); setLyrics(true); }
        else if (onlyPlayerOpen) { e.preventDefault(); setLyrics(false); }
        return;
      }
      if (openDialogs.length > 0) return;
      if (e.code === 'Space') { e.preventDefault(); player.toggle(); }
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); player.seek(usePlayer.getState().position + (e.key === 'ArrowRight' ? 10 : -10)); }
      else if (key === 'm') {
        e.preventDefault();
        const volume = usePlayer.getState().volume;
        if (volume > 0) { previousVolume.current = volume; player.volume(0); }
        else player.volume(previousVolume.current || 0.7);
      }
    };
    window.addEventListener('keydown', handle); return () => window.removeEventListener('keydown', handle);
  }, [api, prefs.shortcuts, navigate, lyrics]);
  function openPanelMode(mode: 'queue' | 'devices') { panelTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null; setPanelMode(mode); setMenu(false); if (mobile) return; if (compactPanel) setPanelOverlay(true); else prefs.update({ sidePanel: true }); }
  function togglePanelMode(mode: 'queue' | 'devices') { if (panelMode === mode && (mobile || panelVisible)) setPanelMode('none'); else openPanelMode(mode); }
  if (!api) return <Login />;
  return <div style={{ '--panel-width': panelWidthCss(prefs.panelWidth) } as CSSProperties} className={`app-shell workspace-shell ${!mobile && !compactPanel && prefs.sidePanel ? 'with-now-panel' : ''} ${!mobile && panelOverlay ? 'panel-overlay-open' : ''}`}>
    <WorkspaceHeader identity={api.identity} username={api.username} menuOpen={menu} panelOpen={panelVisible} toggleMenu={() => { setPanelOverlay(false); setMenu(!menu); }} togglePanel={() => { setMenu(false); if (compactPanel) setPanelOverlay(!panelOverlay); else prefs.update({sidePanel:!prefs.sidePanel}); }} logout={() => logout(false)} />
    <aside id="workspace-sidebar" inert={mobile && !menu || panelOverlay} className={`sidebar ${menu ? 'open' : ''}`}>
      <nav className="sidebar-primary" aria-label="主导航">{navigation.map(({ to, name, icon: Icon }) => <NavLink key={to} to={to} onClick={() => setMenu(false)}><Icon size={20} /><span>{name}</span></NavLink>)}</nav>
      <ScrollArea className="sidebar-scroll" scope={library.libraryId} label="歌单导航滚动条"><PlaylistTree key={library.libraryId} closeNavigation={() => setMenu(false)} /></ScrollArea>
    </aside>{menu && <button className="menu-scrim" aria-label="关闭导航遮罩" onClick={() => setMenu(false)} />}
    <div className="app-main" inert={mobile && menu || panelOverlay}><main id="workspace-content" tabIndex={-1} ref={contentRef} className="content with-overlay-scrollbar" key={library.libraryId}><Suspense fallback={<div className="loading" role="status">正在加载…</div>}><Routes>
      <Route path="/" element={<Home />} /><Route path="/songs" element={<Navigate to="/search?type=songs" replace />} /><Route path="/albums" element={<Albums />} /><Route path="/albums/:id" element={<AlbumDetail addToPlaylist={setAdding} />} /><Route path="/artists" element={<Artists />} /><Route path="/artists/:id" element={<ArtistDetail />} /><Route path="/search" element={<Search addToPlaylist={setAdding} />} /><Route path="/favorites" element={<Favorites addToPlaylist={setAdding} />} /><Route path="/playlists" element={<Playlists />} /><Route path="/playlists/:id" element={<PlaylistDetail addToPlaylist={setAdding} />} /><Route path="/history" element={<History addToPlaylist={setAdding} />} /><Route path="/settings" element={<Settings logout={() => logout(false)} />} /><Route path="*" element={<div className="empty"><h1>页面不存在</h1><NavLink to="/">回到主页</NavLink></div>} />
      <Route path="/recommendations" element={<Recommendations />} />
    </Routes></Suspense></main><ContentScrollbar viewport={contentRef} scope={JSON.stringify([location.key, library.libraryId])} /></div>
    {!mobile && !compactPanel && prefs.sidePanel && <PanelResizeHandle />}{!mobile && panelOverlay && <button className="panel-scrim" aria-label="关闭播放侧栏遮罩" onClick={() => setPanelOverlay(false)} />}
    {!mobile && (prefs.sidePanel || panelOverlay) && <NowPlayingPanel overlayMode={panelVisible ? panelMode : 'none'} overlayTrigger={panelTrigger} closeOverlay={() => setPanelMode('none')} openQueue={() => openPanelMode('queue')} openPlayer={() => currentId && setLyrics(true)} onClose={() => { setPanelMode('none'); if (compactPanel) setPanelOverlay(false); else prefs.update({sidePanel:false}); }} />}
    <div inert={mobile && menu || panelOverlay}><PlayerBar mobile={mobile} queueOpen={panelMode === 'queue' && (mobile || panelVisible)} devicesOpen={panelMode === 'devices' && (mobile || panelVisible)} openQueue={() => togglePanelMode('queue')} openDevices={() => togglePanelMode('devices')} openLyrics={() => currentId && setLyrics(true)} /></div>
    {mobile && panelMode === 'queue' && <MobileQueueSheet onClose={() => setPanelMode('none')} />}
    {mobile && panelMode === 'devices' && <MobileConnectSheet onClose={() => setPanelMode('none')} />}
    {lyrics && <Suspense fallback={null}><LyricsPlayer onClose={() => setLyrics(false)} addToPlaylist={setAdding} /></Suspense>}{adding && <Suspense fallback={null}><AddToPlaylist track={adding} onClose={() => setAdding(null)} /></Suspense>}
    {notice && <div className="toast" role="status">{notice}<IconButton label="关闭提示" onClick={() => useSession.getState().notify('')}><X size={17} /></IconButton></div>}
  </div>;
}
