import { useRef, useState, type FormEvent } from 'react';
import { Laptop, MonitorSpeaker, Pencil, Smartphone } from 'lucide-react';
import { IconButton } from '../../components/Common';
import { Modal } from '../../components/Modal';
import { ScrollArea } from '../../components/ScrollArea';
import { renameCurrentDevice, transferPlaybackTo, useConnect } from '../../storage/deviceConnect';
import { usePlayer } from './engine';
import type { ConnectDevice } from '../../domain/connect';
import './connect-devices.css';

function DeviceIcon({ platform }: { platform: ConnectDevice['platform'] }) {
  return platform === 'mobile' ? <Smartphone size={18} /> : <Laptop size={18} />;
}

export function ConnectPanel({ onSelected }: { onSelected?: () => void }) {
  const { deviceId, deviceName, activeDeviceId, devices, busy } = useConnect();
  const status = usePlayer((s) => s.status);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(deviceName);
  const [error, setError] = useState('');
  const composing = useRef(false);

  const activeDevice = devices.find((item) => item.id === activeDeviceId) ?? null;
  const selfDevice = devices.find((item) => item.id === deviceId) ?? null;
  const otherDevices = devices.filter((item) => item.id !== activeDeviceId);
  const playing = ['playing', 'loading', 'buffering'].includes(status);

  async function selectDevice(targetId: string) {
    setError('');
    await transferPlaybackTo(targetId);
    onSelected?.();
  }

  async function saveName(event: FormEvent) {
    event.preventDefault();
    if (composing.current) return;
    setError('');
    try {
      await renameCurrentDevice(draft);
      setEditing(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : '设备名称保存失败。');
    }
  }

  return <div className="integrated-connect">
    <section>
      <h3>当前播放</h3>
      <div className={`connect-active-card ${activeDevice ? 'is-active' : ''}`}>
        <span className="connect-row-icon" aria-hidden="true">
          {activeDevice ? <DeviceIcon platform={activeDevice.platform} /> : <MonitorSpeaker size={18} />}
        </span>
        <span className="connect-row-copy">
          <strong>{activeDevice ? activeDevice.name : (selfDevice?.name ?? deviceName)}</strong>
          <span>
            {activeDevice
              ? (activeDevice.id === deviceId
                ? (status === 'blocked' ? '需在此设备点击播放' : playing ? '正在此设备播放' : '此设备')
                : (status === 'blocked' ? '需在该设备点击播放' : playing ? '正在此设备播放' : '当前活跃设备'))
              : '此设备'}
          </span>
        </span>
        {activeDevice && playing && <span className="playback-equalizer is-playing" aria-hidden="true"><i /><i /><i /><i /></span>}
      </div>
    </section>

    <section>
      <h3>切换设备{otherDevices.length > 0 && <span>{otherDevices.length} 台在线</span>}</h3>
      {otherDevices.length > 0 ? <div className="connect-device-list" role="list">
        {otherDevices.map((device) => <button key={device.id} type="button" className="connect-device-row" disabled={busy} onClick={() => void selectDevice(device.id)}>
          <span className="connect-row-icon" aria-hidden="true"><DeviceIcon platform={device.platform} /></span>
          <span className="connect-row-copy">
            <strong>{device.name}</strong>
            <span>{device.id === deviceId ? '此设备 · 切回本机播放' : '在线'}</span>
          </span>
        </button>)}
      </div> : <p className="panel-muted">在其他设备登录同一账号后，会显示在这里。</p>}
    </section>

    <section className="connect-self-section">
      <h3>本机名称</h3>
      {editing ? <form className="connect-rename-form" onSubmit={(event) => void saveName(event)}>
        <input aria-label="本机设备名称" value={draft} maxLength={64} autoFocus onChange={(e) => setDraft(e.target.value)}
          onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }} />
        <button type="submit" className="primary-button" disabled={busy || !draft.trim()}>保存</button>
        <button type="button" className="subtle-button" disabled={busy} onClick={() => { setEditing(false); setDraft(deviceName); setError(''); }}>取消</button>
      </form> : <div className="connect-self-row">
        <span>{deviceName}</span>
        <IconButton label="重命名本机" onClick={() => { setDraft(deviceName); setEditing(true); setError(''); }}><Pencil size={15} /></IconButton>
      </div>}
      {error && <p className="form-error" role="alert">{error}</p>}
    </section>
  </div>;
}

export function MobileConnectSheet({ onClose }: { onClose: () => void }) {
  return <Modal title="播放设备" variant="mobile-queue" className="mobile-queue-sheet mobile-connect-sheet" onClose={onClose}>
    <ScrollArea className="mobile-queue-scroll" label="播放设备滚动条"><ConnectPanel onSelected={onClose} /></ScrollArea>
  </Modal>;
}

export function ConnectDeviceButton({ open = false, onToggle, size = 20 }: { open?: boolean; onToggle?: () => void; size?: number }) {
  const { connected, deviceId, activeDeviceId, devices } = useConnect();
  if (!connected || !onToggle) return null;
  const remoteActive = activeDeviceId && activeDeviceId !== deviceId ? devices.find((item) => item.id === activeDeviceId) : null;
  const label = remoteActive ? `播放设备：正在 ${remoteActive.name} 上播放` : '播放设备';
  return <IconButton label={label} className={`icon-button connect-trigger ${remoteActive ? 'is-remote' : ''}`} aria-pressed={open} onClick={onToggle}>
    <MonitorSpeaker size={size} />
  </IconButton>;
}

export function ConnectRemoteBanner({ onOpen }: { onOpen?: () => void }) {
  const { connected, deviceId, activeDeviceId, devices } = useConnect();
  if (!connected || !onOpen || !activeDeviceId || activeDeviceId === deviceId) return null;
  const remote = devices.find((item) => item.id === activeDeviceId);
  if (!remote) return null;
  return <button type="button" className="connect-remote-banner" onClick={onOpen} aria-label={`正在 ${remote.name} 上播放，点击切换设备`}>
    <MonitorSpeaker size={14} aria-hidden="true" />
    <span>正在 <strong>{remote.name}</strong> 上播放</span>
    <span className="connect-remote-action">切换设备</span>
  </button>;
}
