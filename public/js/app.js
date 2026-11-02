import { Signal } from './signal.js';
import { Peer } from './rtc.js';
import { Mixer } from './audio.js';
import {
  BITRATES,
  CODEC_LABEL,
  captureMic,
  captureScreen,
  isHardware,
  priorityOf,
  resolveCodec,
  sendCodecs,
  targetBitrate,
  videoConstraints,
} from './media.js';
import { readInbound, readOutbound } from './stats.js';
import { loadPerson, loadSettings, savePerson, saveSettings } from './store.js';
import { icon } from './icons.js';

const $ = (selector, root = document) => root.querySelector(selector);
const ROOM_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const SPEAK_LEVEL = 0.018;
const SPEAK_HOLD = 280;
const CAN_SHARE = !!navigator.mediaDevices?.getDisplayMedia;
const LIMITS = { cpu: 'CPU', bandwidth: 'bandwidth', other: 'other' };
const CONNECTION_LABEL = {
  new: 'Connecting…',
  connecting: 'Connecting…',
  disconnected: 'Reconnecting…',
  failed: 'Can’t connect',
};

const settings = loadSettings();
const iceReady = fetch('/config')
  .then((r) => r.json())
  .then((c) => c.iceServers)
  .catch(() => [{ urls: 'stun:stun.l.google.com:19302' }]);

const local = {
  micTrack: null,
  screenStream: null,
  screenVideo: null,
  screenAudio: null,
  shareAudio: settings.quality.audio,
  codec: null,
  encoding: () => ({
    maxBitrate: targetBitrate(settings.quality) * 1000,
    maxFramerate: settings.quality.fps,
    degradation: priorityOf(settings.quality).degradation,
    fallback: priorityOf(settings.quality).fallback,
  }),
  bwe: () => {
    const kbps = targetBitrate(settings.quality);
    return { start: Math.min(kbps, 6000), min: Math.min(Math.round(kbps / 4), 2500) };
  },
};

const app = {
  room: null,
  id: null,
  signal: null,
  mixer: null,
  iceServers: [],
  muted: false,
  deafened: false,
  micBlocked: false,
  peers: new Map(),
  watchers: new Set(),
  focus: null,
  selfTile: null,
  selfStream: null,
  invite: null,
  timers: [],
  loud: new Map(),
  pop: null,
  popTrigger: null,
  popPeer: null,
  menuTile: null,
  stripHidden: false,
  statsBusy: false,
  codecRender: 0,
  resizer: null,
  joining: false,
};

const dom = {
  lobby: $('#lobby'),
  lobbyLead: $('#lobby-lead'),
  lobbyTitle: $('#lobby-title'),
  lobbySub: $('#lobby-sub'),
  lobbyForm: $('#lobby-form'),
  name: $('#name'),
  lobbyGo: $('#lobby-go'),
  lobbyAlt: $('#lobby-alt'),
  lobbyNote: $('#lobby-note'),
  room: $('#room'),
  roomCode: $('#room-code'),
  copyLink: $('#copy-link'),
  conn: $('#conn'),
  stageBox: $('#stage-box'),
  grid: $('#grid'),
  stripToggle: $('#strip-toggle'),
  btnMic: $('#btn-mic'),
  btnDeafen: $('#btn-deafen'),
  btnShare: $('#btn-share'),
  btnShareOpts: $('#btn-share-opts'),
  btnSettings: $('#btn-settings'),
  btnLeave: $('#btn-leave'),
  sharePop: $('#share-pop'),
  shareTabs: [...document.querySelectorAll('#share-pop [role="tab"]')],
  shareBitrate: $('#share-bitrate'),
  shareCodec: $('#share-codec'),
  codecHint: $('#codec-hint'),
  shareAudio: $('#share-audio'),
  shareWindowAudio: $('#share-window-audio'),
  shareWindowHint: $('#share-window-hint'),
  shareGo: $('#share-go'),
  userPop: $('#user-pop'),
  userPopAvatar: $('#user-pop-avatar'),
  userPopName: $('#user-pop-name'),
  userPopValue: $('#user-pop-value'),
  userPopVolume: $('#user-pop-volume'),
  userPopMute: $('#user-pop-mute'),
  streamMenu: $('#stream-menu'),
  menuName: $('#stream-menu-name'),
  menuAudio: $('#stream-menu-audio'),
  menuVolume: $('#stream-menu-volume'),
  menuValue: $('#stream-menu-value'),
  menuMute: $('#stream-menu-mute'),
  menuView: $('#stream-menu-view'),
  menuStats: $('#stream-menu-stats'),
  settings: $('#settings'),
  settingsClose: $('#settings-close'),
  setName: $('#set-name'),
  setMic: $('#set-mic'),
  setMeter: $('#set-meter'),
  setSpeakerField: $('#set-speaker-field'),
  setSpeaker: $('#set-speaker'),
  setNs: $('#set-ns'),
  setEc: $('#set-ec'),
  setAgc: $('#set-agc'),
  toasts: $('#toasts'),
};

function init() {
  for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = icon(el.dataset.icon);
  let path = '';
  try {
    path = decodeURIComponent(location.pathname.slice(1)).toLowerCase();
  } catch {}
  app.room = ROOM_RE.test(path) ? path : null;
  dom.name.value = settings.name;
  bindLobby();
  bindRoom();
  bindSharePop();
  bindUserPop();
  bindStreamMenu();
  bindSettings();
  bindGlobal();
  showLobby(app.room ? 'join' : 'create');
}

function hue(name) {
  let h = 0;
  for (const ch of String(name || '')) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return h % 360;
}

function initial(name) {
  return ([...String(name || '').trim()][0] || '?').toUpperCase();
}

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function randomHex(bytes) {
  return [...crypto.getRandomValues(new Uint8Array(bytes))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function makeRoomId() {
  const letters = 'abcdefghijkmnpqrstuvwxyz';
  const s = [...crypto.getRandomValues(new Uint8Array(10))].map((b) => letters[b % letters.length]).join('');
  return `${s.slice(0, 3)}-${s.slice(3, 7)}-${s.slice(7)}`;
}

function wsUrl() {
  return `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?room=${encodeURIComponent(app.room)}`;
}

function inviteUrl() {
  return `${location.origin}/${app.room}`;
}

function ownerOf(key) {
  return key.slice(0, key.lastIndexOf(':'));
}

function displayName(peer) {
  return peer.state.name || 'Guest';
}

function fillSlider(slider) {
  const min = Number(slider.min) || 0;
  const max = Number(slider.max) || 100;
  slider.style.setProperty('--p', `${((Number(slider.value) - min) / (max - min)) * 100}%`);
}

function sliderVolume(slider) {
  const value = Number(slider.value);
  if (Math.abs(value - 100) <= 6) {
    slider.value = '100';
    return 100;
  }
  return value;
}

function mbps(kbps) {
  return `${(kbps / 1000).toFixed(1)} Mb/s`;
}

function voiceGain(peer) {
  return peer.localMute ? 0 : peer.voice / 100;
}

function streamGain(peer) {
  return peer.watching && !peer.streamMuted ? peer.stream / 100 : 0;
}

function rememberPerson(peer) {
  savePerson(peer.state.name, { voice: peer.voice, stream: peer.stream, muted: peer.localMute });
}

const LOBBY_COPY = {
  create: () => ({
    lead: '',
    title: 'Talk and stream games with your friends',
    sub: 'Voice and screen sharing that goes straight from your browser to theirs. No account, nothing to install.',
    go: 'Create room',
    code: false,
  }),
  join: () => ({
    lead: 'You’re invited to',
    title: app.room,
    sub: 'Your microphone turns on when you join. You can mute it anytime.',
    go: 'Join room',
    code: true,
  }),
  left: () => ({ lead: 'You left', title: app.room, sub: '', go: 'Rejoin', code: true, alt: true }),
  full: (extra) => ({
    lead: 'This room is full',
    title: app.room,
    sub: `Rooms hold up to ${extra.max || 12} people. Try again when someone leaves.`,
    go: 'Try again',
    code: true,
    alt: true,
  }),
};

function showLobby(mode, extra = {}) {
  const copy = LOBBY_COPY[mode](extra);
  dom.room.hidden = true;
  dom.lobby.hidden = false;
  document.title = 'Meetup';
  dom.lobbyLead.hidden = !copy.lead;
  dom.lobbyLead.textContent = copy.lead;
  dom.lobbyTitle.textContent = copy.title;
  dom.lobbyTitle.classList.toggle('is-code', copy.code);
  dom.lobbySub.hidden = !copy.sub;
  dom.lobbySub.textContent = copy.sub;
  dom.lobbyGo.textContent = copy.go;
  dom.lobbyGo.disabled = false;
  dom.lobbyAlt.hidden = !copy.alt;
  dom.lobbyNote.textContent = window.isSecureContext
    ? ''
    : 'Open this page over HTTPS to use your microphone and share your screen.';
  (dom.name.value ? dom.lobbyGo : dom.name).focus();
}

function bindLobby() {
  dom.lobbyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = dom.name.value.trim();
    if (!name) {
      dom.lobbyNote.textContent = 'Add your name so friends know who joined.';
      dom.name.focus();
      return;
    }
    settings.name = name;
    saveSettings(settings);
    if (!app.room) {
      app.room = makeRoomId();
      history.replaceState(null, '', `/${app.room}`);
    }
    join();
  });
  dom.lobbyAlt.addEventListener('click', () => {
    app.room = null;
    history.replaceState(null, '', '/');
    showLobby('create');
  });
}

async function join() {
  if (app.joining) return;
  app.joining = true;
  dom.lobbyGo.disabled = true;
  app.mixer = new Mixer();
  app.mixer.resume();
  if (settings.speakerId) app.mixer.setSink(settings.speakerId);
  app.id = randomHex(12);
  app.muted = false;
  app.deafened = false;
  app.micBlocked = false;
  app.focus = null;
  try {
    app.iceServers = await iceReady;
    local.codec = await resolveCodec(settings.quality);
  } finally {
    app.joining = false;
  }
  showRoom();
  openMic();
  app.signal = new Signal(wsUrl(), {
    onOpen: onSignalOpen,
    onMessage: onSignalMessage,
    onDown: () => setConnected(false),
  });
  app.timers.push(setInterval(tickLevels, 100), setInterval(tickStats, 1000));
}

function showRoom() {
  dom.lobby.hidden = true;
  dom.room.hidden = false;
  dom.roomCode.textContent = app.room;
  document.title = `${app.room} – Meetup`;
  dom.grid.replaceChildren();
  dom.grid.classList.remove('focus-mode');
  dom.grid.classList.toggle('show-stats', settings.showStats);
  setStripHidden(false);
  app.selfTile = createUserTile('me', null);
  app.invite = createInviteTile();
  dom.grid.append(app.selfTile, app.invite);
  paintSelf();
  renderDock();
  app.resizer = new ResizeObserver(() => layout());
  app.resizer.observe(dom.grid);
  layout();
}

function leave(mode, extra) {
  closePop();
  if (dom.settings.open) dom.settings.close();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (app.signal) {
    app.signal.sendNow({ t: 'leave' });
    app.signal.close();
    app.signal = null;
  }
  for (const id of [...app.peers.keys()]) removePeer(id, false);
  local.screenStream?.getTracks().forEach((t) => t.stop());
  Object.assign(local, { screenStream: null, screenVideo: null, screenAudio: null });
  if (local.micTrack) {
    local.micTrack.onended = null;
    local.micTrack.stop();
    local.micTrack = null;
  }
  app.timers.forEach(clearInterval);
  app.timers = [];
  app.resizer?.disconnect();
  app.resizer = null;
  app.mixer?.close();
  app.mixer = null;
  app.watchers.clear();
  app.loud.clear();
  app.focus = null;
  app.selfTile = null;
  app.selfStream = null;
  app.invite = null;
  dom.grid.replaceChildren();
  dom.grid.classList.remove('focus-mode');
  setConnected(true);
  showLobby(mode, extra);
}

function myState() {
  return {
    name: settings.name,
    muted: app.muted || app.deafened || !local.micTrack,
    deafened: app.deafened,
    sharing: !!local.screenVideo,
    codec: local.codec,
  };
}

function broadcastState() {
  app.signal?.send({ t: 'state', state: myState() });
  paintSelf();
}

function setConnected(ok) {
  dom.conn.hidden = ok;
}

function onSignalOpen() {
  app.signal.sendNow({ t: 'join', room: app.room, id: app.id, state: myState() });
}

function onSignalMessage(msg) {
  switch (msg.t) {
    case 'joined':
      onJoined(msg);
      break;
    case 'resumed':
      app.signal.ready(true);
      setConnected(true);
      break;
    case 'peer-joined':
      if (msg.peer?.id) addPeer(msg.peer, false, true);
      break;
    case 'peer-left':
      removePeer(msg.id, true);
      break;
    case 'state':
      onPeerState(msg.id, msg.state);
      break;
    case 'signal':
      onSignal(msg.from, msg.data);
      break;
    case 'error':
      if (msg.code === 'room-full') leave('full', { max: msg.max });
      else toast('This room link isn’t valid. Create a new room instead.');
      break;
  }
}

function onJoined(msg) {
  for (const id of [...app.peers.keys()]) removePeer(id, false);
  app.watchers.clear();
  app.signal.ready(false);
  for (const peer of msg.peers || []) addPeer(peer, true, false);
  setConnected(true);
  paintSelfStream();
  layout();
}

function addPeer(info, initiator, announce) {
  if (app.peers.has(info.id)) removePeer(info.id, false);
  const state = info.state || {};
  const prefs = loadPerson(state.name);
  const peer = {
    id: info.id,
    state,
    conn: 'new',
    rtc: null,
    remote: null,
    voice: prefs.voice,
    stream: prefs.stream,
    localMute: prefs.muted,
    streamMuted: false,
    watching: false,
    tile: null,
    streamTile: null,
    inPrev: null,
    outPrev: null,
  };
  app.peers.set(peer.id, peer);
  peer.tile = createUserTile(peer.id, peer);
  app.invite.before(peer.tile);
  paintPeer(peer);
  peer.rtc = new Peer({
    id: peer.id,
    initiator,
    iceServers: app.iceServers,
    local,
    remoteCodec: state.codec,
    send: (data) => app.signal?.send({ t: 'signal', to: peer.id, data }),
    onBound: (rtc) => attachRemote(peer, rtc),
    onState: (connection) => {
      peer.conn = connection;
      paintPeer(peer);
    },
  });
  syncStreamTile(peer);
  if (announce) {
    toast(`${displayName(peer)} joined`);
    app.mixer?.chime('join');
  }
  layout();
}

function attachRemote(peer, rtc) {
  peer.remote = rtc.remote;
  app.mixer?.add(`${peer.id}:mic`, rtc.remote.mic, { volume: voiceGain(peer) });
  app.mixer?.add(`${peer.id}:screen`, rtc.remote.audio, { volume: streamGain(peer), bus: 'stream' });
  if (peer.watching) attachStream(peer);
}

function removePeer(id, announce) {
  const peer = app.peers.get(id);
  if (!peer) return;
  peer.rtc?.close();
  app.mixer?.remove(`${id}:mic`);
  app.mixer?.remove(`${id}:screen`);
  peer.tile?.remove();
  if (peer.streamTile) dropStreamTile(peer.streamTile);
  app.peers.delete(id);
  app.loud.delete(id);
  if (app.watchers.delete(id)) paintSelfStream();
  if (app.popPeer === peer) closePop();
  if (app.focus && ownerOf(app.focus) === id) setFocus(null);
  if (announce) {
    toast(`${displayName(peer)} left`);
    app.mixer?.chime('leave');
  }
  layout();
}

function onPeerState(id, state) {
  const peer = app.peers.get(id);
  if (!peer || !state) return;
  const before = peer.state;
  peer.state = state;
  if (state.codec !== before.codec) peer.rtc.setRemoteCodec(state.codec);
  if (state.sharing && !before.sharing) {
    toast(`${displayName(peer)} is sharing their screen`);
    app.mixer?.chime('live');
  }
  paintPeer(peer);
  syncStreamTile(peer);
  layout();
}

function onSignal(from, data) {
  const peer = app.peers.get(from);
  if (!peer || !data) return;
  if (data.type === 'watch') setWatcher(peer, !!data.on);
  else peer.rtc.handle(data);
}

function setWatcher(peer, on) {
  const live = on && !!local.screenVideo;
  if (live) app.watchers.add(peer.id);
  else app.watchers.delete(peer.id);
  peer.rtc.watching = live;
  peer.outPrev = null;
  peer.rtc.sync();
  paintSelfStream();
}

function createUserTile(key, peer) {
  const el = document.createElement('div');
  el.className = 'tile user';
  el.dataset.key = key;
  el.innerHTML =
    '<div class="avatar"></div><div class="tag"><span class="tag-icons"></span><span class="tag-name"></span><span class="tag-status"></span></div>';
  if (peer) {
    el.tabIndex = 0;
    el.setAttribute('role', 'button');
    el.setAttribute('aria-haspopup', 'dialog');
    const open = (event) => openUserPop(peer, event);
    el.addEventListener('click', open);
    el.addEventListener('contextmenu', (event) => {
      event.preventDefault();
      open(event);
    });
    el.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        open(event);
      }
    });
  }
  return el;
}

function paintUser(el, { name, muted, deafened, localMute, status, weak }) {
  el.style.setProperty('--hue', hue(name));
  el.querySelector('.avatar').textContent = initial(name);
  el.querySelector('.tag-name').textContent = name;
  const icons = [];
  if (deafened) icons.push(icon('headphonesOff'));
  else if (muted) icons.push(icon('micOff'));
  if (localMute) icons.push(icon('volumeOff'));
  el.querySelector('.tag-icons').innerHTML = icons.join('');
  el.querySelector('.tag-status').textContent = status || '';
  el.classList.toggle('weak', !!weak);
}

function paintSelf() {
  if (!app.selfTile) return;
  paintUser(app.selfTile, {
    name: settings.name,
    muted: app.muted || !local.micTrack,
    deafened: app.deafened,
    status: !local.micTrack && app.micBlocked ? 'Mic blocked' : '',
  });
  app.selfTile.setAttribute('aria-label', `${settings.name} (you)`);
}

function paintPeer(peer) {
  if (!peer.tile) return;
  const name = displayName(peer);
  paintUser(peer.tile, {
    name,
    muted: peer.state.muted,
    deafened: peer.state.deafened,
    localMute: peer.localMute,
    status: CONNECTION_LABEL[peer.conn] || '',
    weak: peer.conn !== 'connected',
  });
  peer.tile.setAttribute('aria-label', `${name}, volume options`);
}

function createInviteTile() {
  const el = document.createElement('div');
  el.className = 'tile invite';
  el.dataset.key = 'invite';
  el.innerHTML =
    '<p class="invite-title">It’s just you here</p><p class="invite-text">Send this link to friends so they can join.</p><button class="invite-link" type="button"><span class="invite-url"></span><span class="invite-copy">Copy link</span></button>';
  el.querySelector('.invite-url').textContent = inviteUrl().replace(/^https?:\/\//, '');
  el.querySelector('.invite-link').addEventListener('click', copyInvite);
  return el;
}

function createStreamTile(key, self) {
  const el = document.createElement('div');
  el.className = self ? 'tile stream self' : 'tile stream';
  el.dataset.key = key;
  el.innerHTML = `
    <video playsinline muted></video>
    ${self ? '' : '<button class="cover" type="button"><span class="live">Live</span><span class="cover-name"></span><span class="btn primary sm">Watch stream</span></button>'}
    <div class="loading"><span class="spinner"></span></div>
    <div class="osd"></div>
    <div class="tag"><span class="live-dot"></span><span class="tag-name"></span><span class="tag-status"></span></div>
    <div class="hud">
      ${self ? '' : '<div class="hud-vol"><button class="hud-btn" type="button" data-act="mute-stream"></button><input class="slider" type="range" min="0" max="600" step="1" aria-label="Stream volume"></div>'}
      <button class="hud-btn" type="button" data-act="fullscreen"></button>
      <button class="hud-btn" type="button" data-act="stop"></button>
    </div>`;
  el.addEventListener('click', (event) => {
    const action = event.target.closest('[data-act]');
    if (action) {
      streamAction(el, action.dataset.act);
      return;
    }
    if (event.target.closest('.cover')) {
      watch(app.peers.get(ownerOf(key)));
      return;
    }
    if (event.target.closest('.hud')) return;
    const watching = self || app.peers.get(ownerOf(key))?.watching;
    if (watching && app.focus !== key) setFocus(key);
  });
  el.addEventListener('dblclick', (event) => {
    if (event.target.closest('.hud, .cover')) return;
    if (app.focus === key) toggleFullscreen(el);
  });
  el.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    openStreamMenu(el, event);
  });
  el.addEventListener('pointermove', () => pokeHud(el));
  el.addEventListener('pointerleave', () => el.classList.remove('hud-on'));
  const slider = el.querySelector('.hud .slider');
  slider?.addEventListener('input', () => {
    const peer = app.peers.get(ownerOf(key));
    if (peer) setStreamVolume(peer, sliderVolume(slider));
  });
  paintHud(el);
  return el;
}

function dropStreamTile(tile) {
  if (app.menuTile === tile) closePop();
  if (document.fullscreenElement === tile) document.exitFullscreen().catch(() => {});
  tile.remove();
}

function setStreamVolume(peer, volume) {
  peer.stream = volume;
  peer.streamMuted = false;
  app.mixer?.setVolume(`${peer.id}:screen`, streamGain(peer));
  rememberPerson(peer);
  paintPeerStream(peer);
}

function setStreamMuted(peer, muted) {
  peer.streamMuted = muted;
  if (!muted && peer.stream === 0) peer.stream = 100;
  app.mixer?.setVolume(`${peer.id}:screen`, streamGain(peer));
  paintPeerStream(peer);
}

function setShowStats(on) {
  settings.showStats = on;
  saveSettings(settings);
  dom.grid.classList.toggle('show-stats', on);
  if (on) tickStats();
  else for (const tile of dom.grid.querySelectorAll('.tile.stream')) renderOsd(tile, []);
}

function setHudButton(tile, action, glyph, label) {
  const button = tile.querySelector(`[data-act="${action}"]`);
  if (!button) return;
  if (button.dataset.glyph !== glyph) {
    button.innerHTML = icon(glyph);
    button.dataset.glyph = glyph;
  }
  button.dataset.tip = label;
  button.setAttribute('aria-label', label);
}

function paintHud(tile) {
  const self = ownerOf(tile.dataset.key) === 'me';
  const full = document.fullscreenElement === tile;
  setHudButton(tile, 'fullscreen', full ? 'exitFullscreen' : 'fullscreen', full ? 'Exit full screen' : 'Full screen');
  setHudButton(tile, 'stop', 'x', self ? 'Stop sharing' : 'Stop watching');
}

function streamAction(tile, action) {
  const key = tile.dataset.key;
  const id = ownerOf(key);
  const peer = app.peers.get(id);
  if (action === 'watch') {
    watch(peer);
  } else if (action === 'focus') {
    setFocus(app.focus === key ? null : key);
  } else if (action === 'fullscreen') {
    toggleFullscreen(tile);
  } else if (action === 'stop') {
    if (id === 'me') stopShare();
    else unwatch(peer);
  } else if (action === 'mute-stream' && peer) {
    setStreamMuted(peer, !peer.streamMuted);
  }
}

function pokeHud(tile) {
  tile.classList.add('hud-on');
  clearTimeout(tile.hudTimer);
  tile.hudTimer = setTimeout(() => {
    if (!tile.querySelector('.hud')?.matches(':hover')) tile.classList.remove('hud-on');
  }, 2200);
}

function toggleFullscreen(tile) {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else tile.requestFullscreen?.().catch(() => {});
}

function syncStreamTile(peer) {
  const key = `${peer.id}:screen`;
  if (peer.state.sharing) {
    if (!peer.streamTile) {
      peer.streamTile = createStreamTile(key, false);
      peer.tile.after(peer.streamTile);
    }
    paintPeerStream(peer);
    return;
  }
  if (!peer.streamTile) return;
  if (peer.watching) unwatch(peer, false);
  if (app.focus === key) setFocus(null);
  dropStreamTile(peer.streamTile);
  peer.streamTile = null;
}

function paintPeerStream(peer) {
  const tile = peer.streamTile;
  if (!tile) return;
  const name = displayName(peer);
  tile.style.setProperty('--hue', hue(name));
  tile.classList.toggle('watching', peer.watching);
  tile.querySelector('.cover-name').textContent = name;
  tile.querySelector('.cover').setAttribute('aria-label', `Watch ${name}’s stream`);
  tile.querySelector('.tag-name').textContent = name;
  const slider = tile.querySelector('.hud .slider');
  slider.value = String(peer.stream);
  fillSlider(slider);
  const silent = peer.streamMuted || peer.stream === 0;
  setHudButton(tile, 'mute-stream', silent ? 'volumeOff' : 'volume', silent ? 'Unmute stream' : 'Mute stream');
  if (app.menuTile === tile) renderStreamMenu(tile);
}

function paintSelfStream() {
  const tile = app.selfStream;
  if (!tile) return;
  tile.style.setProperty('--hue', hue(settings.name));
  tile.querySelector('.tag-name').textContent = 'Your screen';
  const count = app.watchers.size;
  tile.querySelector('.tag-status').textContent = count ? `${count} watching` : 'No viewers yet';
}

function watch(peer) {
  if (!peer?.state.sharing || !peer.streamTile) return;
  if (!peer.watching) {
    peer.watching = true;
    peer.inPrev = null;
    peer.streamTile.classList.add('is-loading');
    app.signal?.send({ t: 'signal', to: peer.id, data: { type: 'watch', on: true } });
    attachStream(peer);
    app.mixer?.setVolume(`${peer.id}:screen`, streamGain(peer));
  }
  paintPeerStream(peer);
  setFocus(`${peer.id}:screen`);
}

function unwatch(peer, notify = true) {
  if (!peer?.watching) return;
  peer.watching = false;
  if (notify) app.signal?.send({ t: 'signal', to: peer.id, data: { type: 'watch', on: false } });
  app.mixer?.setVolume(`${peer.id}:screen`, 0);
  const tile = peer.streamTile;
  if (tile) {
    if (document.fullscreenElement === tile) document.exitFullscreen().catch(() => {});
    tile.querySelector('video').srcObject = null;
    tile.classList.remove('is-loading');
    renderOsd(tile, []);
    paintPeerStream(peer);
  }
  if (app.focus === `${peer.id}:screen`) setFocus(null);
}

function attachStream(peer) {
  const tile = peer.streamTile;
  if (!tile || !peer.remote) return;
  const video = tile.querySelector('video');
  const ready = () => tile.classList.remove('is-loading');
  tile.classList.add('is-loading');
  video.onloadeddata = ready;
  video.onresize = ready;
  video.srcObject = new MediaStream([peer.remote.video]);
  video.play().catch(() => {});
}

function setFocus(key) {
  if (key && ![...dom.grid.children].some((t) => t.dataset.key === key)) key = null;
  app.focus = key;
  for (const tile of dom.grid.children) tile.classList.toggle('focused', !!key && tile.dataset.key === key);
  dom.grid.classList.toggle('focus-mode', !!key);
  layout();
}

function setStripHidden(hidden) {
  app.stripHidden = hidden;
  dom.grid.classList.toggle('strip-hidden', hidden);
  setControl(dom.stripToggle, hidden ? 'chevronUp' : 'chevronDown', hidden ? 'Show participants' : 'Hide participants');
  layout();
}

function layout() {
  if (dom.room.hidden || !app.invite) return;
  const grid = dom.grid;
  app.invite.hidden = app.peers.size > 0 || !!app.focus;
  const tiles = [...grid.children].filter((t) => !t.hidden && !t.classList.contains('focused'));
  const gap = 12;
  const width = grid.clientWidth;
  const height = grid.clientHeight;
  dom.stripToggle.hidden = !app.focus || !tiles.length;
  if (app.focus) {
    const shown = tiles.length > 0 && !app.stripHidden;
    const strip = shown ? Math.round(Math.min(120, Math.max(72, height * 0.17))) : 0;
    dom.stageBox.style.setProperty('--strip-h', `${strip}px`);
    dom.stageBox.style.setProperty('--strip-gap', shown ? `${gap}px` : '0px');
    return;
  }
  const count = Math.max(1, tiles.length);
  let best = 0;
  for (let cols = 1; cols <= count; cols++) {
    const rows = Math.ceil(count / cols);
    let w = (width - gap * (cols - 1)) / cols;
    if (((w * 9) / 16) * rows + gap * (rows - 1) > height) w = (((height - gap * (rows - 1)) / rows) * 16) / 9;
    best = Math.max(best, w);
  }
  const w = Math.floor(Math.max(120, Math.min(best, 880)));
  grid.style.setProperty('--tile-w', `${w}px`);
  grid.style.setProperty('--tile-h', `${Math.floor((w * 9) / 16)}px`);
}

async function startShare() {
  if (local.screenVideo || !CAN_SHARE || !app.mixer) return;
  closePop();
  let stream;
  try {
    stream = await captureScreen(settings.quality);
  } catch (err) {
    if (err.name !== 'NotAllowedError' && err.name !== 'AbortError') toast(`Screen sharing failed: ${err.message}`);
    return;
  }
  if (!app.mixer || local.screenVideo) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const video = stream.getVideoTracks()[0];
  const audio = stream.getAudioTracks()[0] || null;
  video.contentHint = priorityOf(settings.quality).hint;
  if (audio) audio.contentHint = 'music';
  video.addEventListener('ended', () => {
    if (local.screenVideo === video) stopShare();
  });
  Object.assign(local, { screenStream: stream, screenVideo: video, screenAudio: audio, shareAudio: settings.quality.audio });
  app.selfStream = createStreamTile('me:screen', true);
  app.selfTile.after(app.selfStream);
  const preview = app.selfStream.querySelector('video');
  preview.srcObject = new MediaStream([video]);
  preview.play().catch(() => {});
  paintSelfStream();
  broadcastState();
  renderDock();
  layout();
  app.mixer.chime('live');
  if (settings.quality.audio && !audio) {
    toast(`No audio captured. Turn on "Share window audio" or "Share system audio" in Chrome's picker to include game sound.`);
  }
}

function stopShare() {
  if (!local.screenVideo) return;
  local.screenStream.getTracks().forEach((t) => t.stop());
  Object.assign(local, { screenStream: null, screenVideo: null, screenAudio: null });
  app.watchers.clear();
  for (const peer of app.peers.values()) {
    peer.rtc.watching = false;
    peer.rtc.sync();
  }
  if (app.selfStream) {
    dropStreamTile(app.selfStream);
    app.selfStream = null;
  }
  if (app.focus === 'me:screen') setFocus(null);
  broadcastState();
  renderDock();
  layout();
}

async function applyQuality(key) {
  saveSettings(settings);
  if (key === 'codec') {
    const codec = await resolveCodec(settings.quality);
    if (codec !== local.codec) {
      local.codec = codec;
      broadcastState();
      for (const peer of app.peers.values()) {
        peer.rtc.applyCodecs();
        peer.rtc.renegotiate();
      }
    }
  }
  const video = local.screenVideo;
  if (!video) return;
  if (key === 'resolution' || key === 'fps') {
    try {
      await video.applyConstraints(videoConstraints(settings.quality));
    } catch (err) {
      console.warn('constraints', err);
    }
  }
  if (key === 'priority') video.contentHint = priorityOf(settings.quality).hint;
  if (key === 'audio') local.shareAudio = settings.quality.audio;
  for (const id of app.watchers) app.peers.get(id)?.rtc.sync();
}

async function openMic() {
  if (!navigator.mediaDevices?.getUserMedia) {
    app.micBlocked = true;
    renderDock();
    paintSelf();
    return;
  }
  try {
    const stream = await captureMic(settings);
    if (!app.mixer) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    app.micBlocked = false;
    setMicTrack(stream.getAudioTracks()[0]);
  } catch (err) {
    if (!app.mixer) return;
    if (!local.micTrack) {
      app.micBlocked = err.name === 'NotAllowedError' || err.name === 'SecurityError';
      toast(
        app.micBlocked
          ? 'Microphone is blocked. Allow it from the address bar to talk.'
          : 'No microphone found. You can still listen.',
      );
    }
  }
  renderDock();
  broadcastState();
}

function setMicTrack(track) {
  const old = local.micTrack;
  local.micTrack = track || null;
  if (old && old !== track) {
    old.onended = null;
    old.stop();
  }
  if (track) {
    track.enabled = !app.muted && !app.deafened;
    track.onended = () => {
      if (local.micTrack !== track) return;
      setMicTrack(null);
      renderDock();
      broadcastState();
      openMic();
    };
    app.mixer.add('me', track, { output: false });
  } else {
    app.mixer?.remove('me');
  }
  for (const peer of app.peers.values()) peer.rtc.sync();
}

function toggleMute() {
  if (!app.mixer) return;
  if (!local.micTrack) {
    openMic();
    return;
  }
  if (app.deafened) {
    app.deafened = false;
    app.muted = false;
    app.mixer.setDeafened(false);
  } else {
    app.muted = !app.muted;
  }
  applyMic();
  app.mixer.chime(app.muted ? 'mute' : 'unmute');
  broadcastState();
}

function toggleDeafen() {
  if (!app.mixer) return;
  app.deafened = !app.deafened;
  app.mixer.setDeafened(app.deafened);
  applyMic();
  app.mixer.chime(app.deafened ? 'mute' : 'unmute');
  broadcastState();
}

function applyMic() {
  if (local.micTrack) local.micTrack.enabled = !app.muted && !app.deafened;
  renderDock();
}

function setControl(button, glyph, label, state = '') {
  button.innerHTML = icon(glyph);
  button.setAttribute('aria-label', label);
  button.dataset.tip = label;
  button.dataset.state = state;
}

function renderDock() {
  const hasMic = !!local.micTrack;
  const micOff = !hasMic || app.muted || app.deafened;
  const micLabel = !hasMic ? (app.micBlocked ? 'Microphone blocked' : 'Turn on microphone') : micOff ? 'Unmute' : 'Mute';
  setControl(dom.btnMic, micOff ? 'micOff' : 'mic', micLabel, micOff ? 'off' : '');
  setControl(
    dom.btnDeafen,
    app.deafened ? 'headphonesOff' : 'headphones',
    app.deafened ? 'Undeafen' : 'Deafen',
    app.deafened ? 'off' : '',
  );
  const sharing = !!local.screenVideo;
  setControl(dom.btnShare, sharing ? 'screenOff' : 'screen', sharing ? 'Stop sharing' : 'Share screen', sharing ? 'on' : '');
  dom.btnShare.parentElement.hidden = !CAN_SHARE;
  dom.shareGo.textContent = sharing ? 'Stop sharing' : 'Share screen';
  dom.shareGo.classList.toggle('danger', sharing);
  dom.shareGo.classList.toggle('primary', !sharing);
}

function bindRoom() {
  dom.btnMic.addEventListener('click', toggleMute);
  dom.btnDeafen.addEventListener('click', toggleDeafen);
  dom.btnShare.addEventListener('click', () => (local.screenVideo ? stopShare() : startShare()));
  dom.btnShareOpts.addEventListener('click', () => (app.pop === dom.sharePop ? closePop() : openSharePop()));
  dom.btnSettings.addEventListener('click', openSettings);
  dom.btnLeave.addEventListener('click', () => leave('left'));
  dom.copyLink.addEventListener('click', copyInvite);
  dom.stripToggle.addEventListener('click', () => setStripHidden(!app.stripHidden));
}

function tickLevels() {
  if (!app.mixer) return;
  const now = performance.now();
  const raw = app.mixer.level('me');
  markSpeaking(app.selfTile, 'me', app.muted || app.deafened ? 0 : raw, now);
  for (const peer of app.peers.values()) {
    markSpeaking(peer.tile, peer.id, peer.state.muted ? 0 : app.mixer.level(`${peer.id}:mic`), now);
  }
  if (dom.settings.open) dom.setMeter.style.transform = `scaleX(${Math.min(1, raw * 5)})`;
}

function markSpeaking(tile, key, level, now) {
  if (!tile) return;
  if (level > SPEAK_LEVEL) app.loud.set(key, now);
  tile.classList.toggle('speaking', now - (app.loud.get(key) ?? -Infinity) < SPEAK_HOLD);
}

async function tickStats() {
  if (!settings.showStats || app.statsBusy || !app.mixer) return;
  app.statsBusy = true;
  try {
    for (const peer of app.peers.values()) {
      if (!peer.watching || !peer.streamTile || !peer.rtc.rx) continue;
      const result = await readInbound(peer.rtc.rx.video.receiver, peer.inPrev);
      peer.inPrev = result.previous;
      if (peer.watching && peer.streamTile) renderOsd(peer.streamTile, inboundRows(result.data));
    }
    if (app.selfStream && local.screenVideo) {
      const rows = await outboundRows();
      if (app.selfStream) renderOsd(app.selfStream, rows);
    }
  } catch (err) {
    console.warn('stats', err);
  } finally {
    app.statsBusy = false;
  }
}

function inboundRows(d) {
  if (!d) return [];
  const rows = [];
  if (d.width) rows.push(['Resolution', `${d.width}×${d.height}`]);
  if (d.fps != null) rows.push(['Frame rate', `${Math.round(d.fps)} fps`]);
  if (d.kbps != null) rows.push(['Bitrate', mbps(d.kbps)]);
  if (d.codec) rows.push(['Codec', d.hardware ? `${d.codec}, GPU decode` : d.codec]);
  if (d.loss != null) rows.push(['Packet loss', `${d.loss.toFixed(1)}%`]);
  if (d.jitter != null) rows.push(['Jitter', `${Math.round(d.jitter)} ms`]);
  if (d.freezes) rows.push(['Freezes', String(d.freezes)]);
  return rows;
}

async function outboundRows() {
  const s = local.screenVideo.getSettings();
  const rows = [['Capture', `${s.width}×${s.height} at ${Math.round(s.frameRate || 0)} fps`]];
  let encoderShown = false;
  for (const id of app.watchers) {
    const peer = app.peers.get(id);
    if (!peer?.rtc.tx) continue;
    const result = await readOutbound(peer.rtc.tx.video.sender, peer.outPrev);
    peer.outPrev = result.previous;
    const d = result.data;
    if (!d) continue;
    if (!encoderShown && d.codec) {
      const where = d.hardware === true ? ' on GPU' : d.hardware === false ? ' on CPU' : '';
      rows.push(['Encoder', `${d.codec}${where}`]);
      encoderShown = true;
    }
    const parts = [];
    if (d.fps != null) parts.push(`${Math.round(d.fps)} fps`);
    if (d.kbps != null) parts.push(mbps(d.kbps));
    if (d.width) parts.push(`${d.width}×${d.height}`);
    if (d.limit && d.limit !== 'none') parts.push(`limited by ${LIMITS[d.limit] || d.limit}`);
    rows.push([displayName(peer), parts.join(', ') || 'Starting…']);
  }
  if (!app.watchers.size) rows.push(['Viewers', 'None yet']);
  return rows;
}

function renderOsd(tile, rows) {
  const osd = tile.querySelector('.osd');
  if (!osd) return;
  osd.innerHTML = rows.length
    ? `<dl>${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>`
    : '';
}

function openPop(pop, rect, trigger, placement = 'below') {
  closePop();
  pop.hidden = false;
  const box = pop.getBoundingClientRect();
  const margin = 8;
  const cursor = placement === 'cursor';
  const space = cursor ? 0 : 8;
  let left = cursor ? rect.left : rect.left + rect.width / 2 - box.width / 2;
  if (cursor && left + box.width > innerWidth - margin) left -= box.width;
  left = Math.max(margin, Math.min(left, innerWidth - box.width - margin));
  pop.style.left = `${Math.round(left)}px`;
  if (placement === 'above') {
    pop.style.top = 'auto';
    pop.style.bottom = `${Math.round(Math.max(margin, innerHeight - rect.top + 12))}px`;
  } else {
    let top = rect.bottom + space;
    if (top + box.height > innerHeight - margin) top = rect.top - box.height - space;
    top = Math.max(margin, Math.min(top, innerHeight - box.height - margin));
    pop.style.bottom = 'auto';
    pop.style.top = `${Math.round(top)}px`;
  }
  app.pop = pop;
  app.popTrigger = trigger || null;
  trigger?.setAttribute('aria-expanded', 'true');
}

function closePop() {
  if (!app.pop) return;
  app.pop.hidden = true;
  if (app.pop.parentElement !== document.body) document.body.append(app.pop);
  app.popTrigger?.setAttribute('aria-expanded', 'false');
  app.pop = null;
  app.popTrigger = null;
  app.popPeer = null;
  app.menuTile = null;
}

function openSharePop() {
  renderSharePop();
  openPop(dom.sharePop, dom.btnShareOpts.getBoundingClientRect(), dom.btnShareOpts, 'above');
}

function renderSharePop() {
  const q = settings.quality;
  for (const seg of dom.sharePop.querySelectorAll('.seg')) {
    const key = seg.dataset.setting;
    for (const button of seg.querySelectorAll('button')) {
      const on = String(q[key]) === button.dataset.value;
      button.classList.toggle('on', on);
      button.setAttribute('aria-checked', String(on));
    }
  }
  const auto = targetBitrate({ ...q, bitrate: 'auto' });
  dom.shareBitrate.replaceChildren(
    new Option(`Auto (${auto / 1000} Mb/s)`, 'auto'),
    ...BITRATES.map((kbps) => new Option(`${kbps / 1000} Mb/s`, String(kbps))),
  );
  dom.shareBitrate.value = String(q.bitrate);
  if (dom.shareBitrate.value !== String(q.bitrate)) dom.shareBitrate.value = 'auto';
  dom.shareAudio.checked = q.audio;
  renderWindowAudio();
  renderDock();
  renderCodecs();
}

function renderWindowAudio() {
  const q = settings.quality;
  dom.shareWindowAudio.checked = q.windowAudio;
  dom.shareWindowAudio.disabled = !q.audio;
  dom.shareWindowHint.textContent = local.screenVideo
    ? 'Applies to your next share.'
    : "Sharing a window sends only that app's sound.";
}

async function renderCodecs() {
  const token = ++app.codecRender;
  const q = settings.quality;
  const list = sendCodecs();
  const hardware = await Promise.all(list.map((mime) => isHardware(mime, q)));
  const resolved = await resolveCodec({ ...q, codec: 'auto' });
  if (token !== app.codecRender) return;
  dom.shareCodec.replaceChildren(
    new Option(`Auto (${CODEC_LABEL[resolved] || 'H.264'})`, 'auto'),
    ...list.map((mime, i) => new Option(`${CODEC_LABEL[mime]}${hardware[i] ? ' (hardware)' : ''}`, mime)),
  );
  dom.shareCodec.value = list.includes(q.codec) ? q.codec : 'auto';
  const active = q.codec !== 'auto' && list.includes(q.codec) ? q.codec : resolved;
  const label = CODEC_LABEL[active] || 'This codec';
  dom.codecHint.textContent = hardware[list.indexOf(active)]
    ? `${label} encodes on your GPU, so your game keeps its frame rate.`
    : `${label} encodes on your CPU. If your game stutters, lower the resolution or pick a hardware codec.`;
}

function setShareTab(name, focus = false) {
  for (const tab of dom.shareTabs) {
    const on = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !on;
    if (on && focus) tab.focus();
  }
}

function bindSharePop() {
  for (const tab of dom.shareTabs) {
    tab.addEventListener('click', () => setShareTab(tab.dataset.tab));
    tab.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const count = dom.shareTabs.length;
      const next = dom.shareTabs[(dom.shareTabs.indexOf(tab) + (event.key === 'ArrowRight' ? 1 : count - 1)) % count];
      setShareTab(next.dataset.tab, true);
    });
  }
  dom.sharePop.addEventListener('click', (event) => {
    const button = event.target.closest('.seg button');
    if (!button) return;
    const key = button.parentElement.dataset.setting;
    settings.quality[key] = key === 'fps' ? Number(button.dataset.value) : button.dataset.value;
    renderSharePop();
    applyQuality(key);
  });
  dom.shareBitrate.addEventListener('change', () => {
    const value = dom.shareBitrate.value;
    settings.quality.bitrate = value === 'auto' ? 'auto' : Number(value);
    applyQuality('bitrate');
  });
  dom.shareCodec.addEventListener('change', () => {
    settings.quality.codec = dom.shareCodec.value;
    renderCodecs();
    applyQuality('codec');
  });
  dom.shareAudio.addEventListener('change', () => {
    settings.quality.audio = dom.shareAudio.checked;
    renderWindowAudio();
    applyQuality('audio');
  });
  dom.shareWindowAudio.addEventListener('change', () => {
    settings.quality.windowAudio = dom.shareWindowAudio.checked;
    saveSettings(settings);
  });
  dom.shareGo.addEventListener('click', () => {
    if (local.screenVideo) {
      closePop();
      stopShare();
    } else {
      startShare();
    }
  });
}

function openUserPop(peer, event) {
  if (app.pop === dom.userPop && app.popPeer === peer) {
    closePop();
    return;
  }
  const name = displayName(peer);
  dom.userPopName.textContent = name;
  dom.userPopAvatar.textContent = initial(name);
  dom.userPopAvatar.style.setProperty('--hue', hue(name));
  dom.userPopVolume.value = String(peer.voice);
  fillSlider(dom.userPopVolume);
  dom.userPopValue.textContent = `${peer.voice}%`;
  dom.userPopMute.checked = peer.localMute;
  const pointer = event && typeof event.clientX === 'number' && (event.clientX || event.clientY);
  const rect = pointer ? new DOMRect(event.clientX, event.clientY, 0, 0) : peer.tile.getBoundingClientRect();
  openPop(dom.userPop, rect, peer.tile);
  app.popPeer = peer;
}

function applyVoice(peer) {
  app.mixer?.setVolume(`${peer.id}:mic`, voiceGain(peer));
  rememberPerson(peer);
  paintPeer(peer);
}

function bindUserPop() {
  dom.userPopVolume.addEventListener('input', () => {
    const peer = app.popPeer;
    if (!peer) return;
    peer.voice = sliderVolume(dom.userPopVolume);
    fillSlider(dom.userPopVolume);
    dom.userPopValue.textContent = `${peer.voice}%`;
    applyVoice(peer);
  });
  dom.userPopMute.addEventListener('change', () => {
    const peer = app.popPeer;
    if (!peer) return;
    peer.localMute = dom.userPopMute.checked;
    applyVoice(peer);
  });
}

function openStreamMenu(tile, event) {
  closePop();
  const host = document.fullscreenElement === tile ? tile : document.body;
  if (dom.streamMenu.parentElement !== host) host.append(dom.streamMenu);
  renderStreamMenu(tile);
  const pointer = event.clientX || event.clientY;
  const rect = pointer ? new DOMRect(event.clientX, event.clientY, 0, 0) : tile.getBoundingClientRect();
  openPop(dom.streamMenu, rect, null, pointer ? 'cursor' : 'below');
  app.menuTile = tile;
}

function setMenuItem(name, glyph, label, visible) {
  const item = dom.streamMenu.querySelector(`[data-item="${name}"]`);
  item.hidden = !visible;
  if (!visible || item.dataset.label === label) return;
  item.innerHTML = `${icon(glyph)}<span class="menu-label">${label}</span>`;
  item.dataset.label = label;
}

function renderStreamMenu(tile) {
  const key = tile.dataset.key;
  const self = ownerOf(key) === 'me';
  const peer = self ? null : app.peers.get(ownerOf(key));
  const watching = self || !!peer?.watching;
  const focused = app.focus === key;
  const full = document.fullscreenElement === tile;
  dom.menuName.textContent = self ? 'Your screen' : `${displayName(peer)}’s stream`;
  dom.menuAudio.hidden = !peer;
  if (peer) {
    dom.menuVolume.value = String(peer.stream);
    fillSlider(dom.menuVolume);
    dom.menuValue.textContent = `${peer.stream}%`;
    dom.menuMute.checked = peer.streamMuted || peer.stream === 0;
  }
  dom.menuView.hidden = !watching;
  dom.menuStats.checked = settings.showStats;
  setMenuItem('focus', focused ? 'shrink' : 'expand', focused ? 'Back to grid' : 'Focus', !full);
  setMenuItem('fullscreen', full ? 'exitFullscreen' : 'fullscreen', full ? 'Exit full screen' : 'Full screen', true);
  setMenuItem('watch', 'play', 'Watch stream', !watching);
  setMenuItem('stop', 'x', self ? 'Stop sharing' : 'Stop watching', watching);
}

function menuPeer() {
  return app.menuTile ? app.peers.get(ownerOf(app.menuTile.dataset.key)) : null;
}

function bindStreamMenu() {
  const menu = dom.streamMenu;
  for (const type of ['click', 'dblclick', 'contextmenu']) {
    menu.addEventListener(type, (event) => {
      event.stopPropagation();
      if (type === 'contextmenu') event.preventDefault();
    });
  }
  menu.addEventListener('click', (event) => {
    const item = event.target.closest('[data-item]');
    const tile = app.menuTile;
    if (!item || !tile) return;
    closePop();
    streamAction(tile, item.dataset.item);
  });
  dom.menuVolume.addEventListener('input', () => {
    const peer = menuPeer();
    if (peer) setStreamVolume(peer, sliderVolume(dom.menuVolume));
  });
  dom.menuMute.addEventListener('change', () => {
    const peer = menuPeer();
    if (peer) setStreamMuted(peer, dom.menuMute.checked);
  });
  dom.menuStats.addEventListener('change', () => setShowStats(dom.menuStats.checked));
}

function openSettings() {
  closePop();
  dom.setName.value = settings.name;
  dom.setNs.checked = settings.noiseSuppression;
  dom.setEc.checked = settings.echoCancellation;
  dom.setAgc.checked = settings.autoGainControl;
  refreshDevices();
  dom.settings.showModal();
}

async function refreshDevices() {
  let devices = [];
  try {
    devices = await navigator.mediaDevices.enumerateDevices();
  } catch {}
  const usable = (d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications';
  fillDevices(dom.setMic, devices.filter((d) => d.kind === 'audioinput' && usable(d)), settings.micId);
  const outputs = devices.filter((d) => d.kind === 'audiooutput' && usable(d));
  fillDevices(dom.setSpeaker, outputs, settings.speakerId);
  dom.setSpeakerField.hidden = typeof AudioContext.prototype.setSinkId !== 'function' || !outputs.length;
}

function fillDevices(select, devices, current) {
  select.replaceChildren(
    new Option('System default', ''),
    ...devices.map((d, i) => new Option(d.label || `Device ${i + 1}`, d.deviceId)),
  );
  select.value = devices.some((d) => d.deviceId === current) ? current : '';
}

function bindSettings() {
  dom.settingsClose.addEventListener('click', () => dom.settings.close());
  dom.settings.addEventListener('click', (event) => {
    const box = dom.settings.getBoundingClientRect();
    const outside =
      event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
    if (outside && event.target === dom.settings) dom.settings.close();
  });
  dom.setName.addEventListener('change', () => {
    const name = dom.setName.value.trim();
    if (!name) {
      dom.setName.value = settings.name;
      return;
    }
    settings.name = name;
    dom.name.value = name;
    saveSettings(settings);
    paintSelfStream();
    broadcastState();
  });
  dom.setMic.addEventListener('change', () => {
    settings.micId = dom.setMic.value;
    saveSettings(settings);
    openMic();
  });
  dom.setSpeaker.addEventListener('change', () => {
    settings.speakerId = dom.setSpeaker.value;
    saveSettings(settings);
    app.mixer?.setSink(settings.speakerId);
  });
  for (const [input, key] of [
    [dom.setNs, 'noiseSuppression'],
    [dom.setEc, 'echoCancellation'],
    [dom.setAgc, 'autoGainControl'],
  ]) {
    input.addEventListener('change', () => {
      settings[key] = input.checked;
      saveSettings(settings);
      openMic();
    });
  }
}

async function copyInvite() {
  const url = inviteUrl();
  try {
    await navigator.clipboard.writeText(url);
  } catch {
    const area = document.createElement('textarea');
    area.value = url;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.append(area);
    area.select();
    try {
      document.execCommand('copy');
    } catch {}
    area.remove();
  }
  toast('Invite link copied');
}

function toast(text) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = text;
  dom.toasts.append(el);
  while (dom.toasts.children.length > 3) dom.toasts.firstElementChild.remove();
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 300);
  }, 2800);
}

function onKeyDown(event) {
  if (event.key === 'Escape' && app.pop) {
    closePop();
    return;
  }
  if (event.repeat || dom.room.hidden || dom.settings.open || event.ctrlKey || event.metaKey || event.altKey) return;
  if (event.target.closest?.('input, select, textarea, [contenteditable="true"]')) return;
  const key = event.key.toLowerCase();
  if (key === 'm') toggleMute();
  else if (key === 'd') toggleDeafen();
  else if (key === 'f' && app.focus) {
    const tile = dom.grid.querySelector('.tile.focused');
    if (tile) toggleFullscreen(tile);
  } else if (key === 'escape' && app.focus && !document.fullscreenElement) {
    setFocus(null);
  }
}

function bindGlobal() {
  document.addEventListener(
    'pointerdown',
    (event) => {
      if (!app.pop) return;
      if (app.pop.contains(event.target) || app.popTrigger?.contains(event.target)) return;
      closePop();
    },
    true,
  );
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('fullscreenchange', () => {
    if (app.pop === dom.streamMenu) closePop();
    for (const tile of dom.grid.querySelectorAll('.tile.stream')) paintHud(tile);
  });
  window.addEventListener('resize', closePop);
  window.addEventListener('pagehide', () => app.signal?.sendNow({ t: 'leave' }));
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    if (dom.settings.open) refreshDevices();
  });
}

init();
