import { Signal } from './signal.js';
import { Peer } from './rtc.js';
import { Mixer } from './audio.js';
import { canDenoise, canProcess, createVoice } from './voice.js';
import {
  BITRATES,
  CODEC_LABEL,
  captureMic,
  captureScreen,
  encoderLoad,
  isHardware,
  priorityOf,
  resolveCodec,
  sendCodecs,
  targetBitrate,
  videoConstraints,
} from './media.js';
import { readInbound, readOutbound } from './stats.js';
import { StreamGuard, ViewerGuard, isWeakDevice, lightStep, loadSteps, stepConstraints, stepLabel } from './load.js';
import { loadPerson, loadSettings, savePerson, saveSettings } from './store.js';
import { icon } from './icons.js';
import { LANGUAGES, language, longDate, number, setLanguage, systemLanguage, t, translate } from './i18n.js';
import { NEWS } from './news.js';

const $ = (selector, root = document) => root.querySelector(selector);
const ROOM_RE = /^[a-z0-9][a-z0-9-]{2,47}$/;
const SPEAK_LEVEL = 0.001;
const SPEAK_HOLD = 280;
const VIEWER_DOTS = 5;
const CAN_SHARE = !!navigator.mediaDevices?.getDisplayMedia;
const LIMITS = ['cpu', 'bandwidth', 'other'];
const NEWS_SECTIONS = ['new', 'better', 'fixed'];
const CONNECTION_LABEL = {
  new: 'conn.connecting',
  connecting: 'conn.connecting',
  disconnected: 'room.reconnecting',
  failed: 'conn.failed',
};

const settings = loadSettings();
const iceReady = fetch('/config')
  .then((r) => r.json())
  .then((c) => c.iceServers)
  .catch(() => [{ urls: 'stun:stun.l.google.com:19302' }]);

const local = {
  mic: null,
  micTrack: null,
  screenStream: null,
  screenVideo: null,
  screenAudio: null,
  shareAudio: settings.quality.audio,
  codec: null,
  hardware: false,
  guard: null,
  encoding: (rtc) => {
    const source = local.screenVideo?.getSettings();
    const load = encoderLoad(settings.quality, source, app.watchers.size, local.hardware, rtc?.reduced);
    return {
      maxBitrate: Math.round((targetBitrate(settings.quality) * 1000) / load.scale),
      maxFramerate: load.fps,
      scale: load.scale,
      degradation: priorityOf(settings.quality).degradation,
      fallback: priorityOf(settings.quality).fallback,
    };
  },
  bwe: () => {
    const kbps = targetBitrate(settings.quality);
    return { start: Math.min(kbps, 6000), min: Math.min(Math.round(kbps / 4), 2500) };
  },
};

const app = {
  room: null,
  id: null,
  token: null,
  signal: null,
  mixer: null,
  iceServers: [],
  muted: false,
  deafened: false,
  micBlocked: false,
  micSeq: 0,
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
  healthBusy: false,
  switching: false,
  codecRender: 0,
  resizer: null,
  joining: false,
  lobby: { mode: 'create', extra: {} },
  settingsTab: 'voice',
  listened: null,
  echoing: null,
  testing: false,
  tipTarget: null,
};

const dom = {
  lobby: $('#lobby'),
  lobbyLead: $('#lobby-lead'),
  lobbyTitle: $('#lobby-title'),
  lobbySub: $('#lobby-sub'),
  lobbyForm: $('#lobby-form'),
  name: $('#name'),
  lobbyGo: $('#lobby-go'),
  lobbyMic: $('#lobby-mic'),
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
  shareSwitch: $('#share-switch'),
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
  setTabs: [...document.querySelectorAll('#settings [role="tab"]')],
  setName: $('#set-name'),
  setLanguage: $('#set-language'),
  setMic: $('#set-mic'),
  setSpeakerField: $('#set-speaker-field'),
  setSpeaker: $('#set-speaker'),
  setInVolume: $('#set-in-volume'),
  setInValue: $('#set-in-value'),
  setOutVolume: $('#set-out-volume'),
  setOutValue: $('#set-out-value'),
  setAuto: $('#set-auto'),
  setSens: $('#set-sens'),
  setThreshold: $('#set-threshold'),
  setThresholdValue: $('#set-threshold-value'),
  setSensHint: $('#set-sens-hint'),
  setTest: $('#set-test'),
  setNs: $('#set-ns'),
  setNsHint: $('#set-ns-hint'),
  setEc: $('#set-ec'),
  setAgc: $('#set-agc'),
  news: $('#news'),
  newsDate: $('#news-date'),
  newsIntro: $('#news-intro'),
  newsList: $('#news-list'),
  newsClose: $('#news-close'),
  newsOk: $('#news-ok'),
  toasts: $('#toasts'),
  tip: $('#tip'),
};

function init() {
  for (const el of document.querySelectorAll('[data-icon]')) el.innerHTML = icon(el.dataset.icon);
  setLanguage(settings.language);
  translate();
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
  bindNews();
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
  return peer.state.name || t('peer.guest');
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
  return `${number(kbps / 1000, 1)} Mb/s`;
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
    title: t('lobby.createTitle'),
    sub: t('lobby.createSub'),
    go: t('lobby.create'),
    code: false,
  }),
  join: () => ({
    lead: t('lobby.invited'),
    title: app.room,
    sub: t('lobby.joinSub'),
    go: t('lobby.join'),
    code: true,
  }),
  left: () => ({ lead: t('lobby.left'), title: app.room, sub: '', go: t('lobby.rejoin'), code: true, alt: true }),
  full: (extra) => ({
    lead: t('lobby.full'),
    title: app.room,
    sub: t('lobby.fullSub', { max: extra.max || 12 }),
    go: t('lobby.retry'),
    code: true,
    alt: true,
  }),
};

function showLobby(mode, extra = {}) {
  app.lobby = { mode, extra };
  dom.room.hidden = true;
  dom.lobby.hidden = false;
  document.title = 'Meetup';
  dom.lobbyGo.disabled = false;
  paintLobby();
  (dom.name.value ? dom.lobbyGo : dom.name).focus();
}

function paintLobby() {
  const copy = LOBBY_COPY[app.lobby.mode](app.lobby.extra);
  dom.lobbyLead.hidden = !copy.lead;
  dom.lobbyLead.textContent = copy.lead;
  dom.lobbyTitle.textContent = copy.title;
  dom.lobbyTitle.classList.toggle('is-code', copy.code);
  dom.lobbySub.hidden = !copy.sub;
  dom.lobbySub.textContent = copy.sub;
  dom.lobbyGo.textContent = copy.go;
  dom.lobbyAlt.hidden = !copy.alt;
  dom.lobbyNote.textContent = window.isSecureContext ? '' : t('lobby.https');
  paintLobbyMic();
}

function paintLobbyMic() {
  const muted = settings.micMuted;
  setControl(dom.lobbyMic, muted ? 'micOff' : 'mic', t(muted ? 'dock.micOn' : 'lobby.micOff'), muted ? 'off' : '');
}

function setMicMuted(muted) {
  settings.micMuted = muted;
  saveSettings(settings);
}

function bindLobby() {
  dom.lobbyForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = dom.name.value.trim();
    if (!name) {
      dom.lobbyNote.textContent = t('lobby.nameNeeded');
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
  dom.lobbyMic.addEventListener('click', () => {
    setMicMuted(!settings.micMuted);
    paintLobbyMic();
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
  app.mixer.setOutputVolume(settings.outputVolume / 100);
  if (settings.speakerId) app.mixer.setSink(settings.speakerId);
  app.id = randomHex(12);
  app.token = randomHex(16);
  app.muted = settings.micMuted;
  app.deafened = false;
  app.micBlocked = false;
  app.focus = null;
  try {
    app.iceServers = await iceReady;
    await resolveEncoder();
  } finally {
    app.joining = false;
  }
  showRoom();
  openNews();
  openMic();
  app.signal = new Signal(wsUrl(), {
    onOpen: onSignalOpen,
    onMessage: onSignalMessage,
    onDown: () => setConnected(false),
  });
  app.timers.push(setInterval(tickLevels, 100), setInterval(tickStats, 1000), setInterval(tickHealth, 2000));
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
  hideTip();
  if (dom.settings.open) dom.settings.close();
  if (dom.news.open) dom.news.close();
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  if (app.signal) {
    app.signal.sendNow({ t: 'leave' });
    app.signal.close();
    app.signal = null;
  }
  for (const id of [...app.peers.keys()]) removePeer(id, false);
  local.screenStream?.getTracks().forEach((t) => t.stop());
  Object.assign(local, { screenStream: null, screenVideo: null, screenAudio: null, guard: null });
  app.micSeq++;
  closeMic(local.mic);
  local.mic = null;
  local.micTrack = null;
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
    viewers: local.screenVideo ? [...app.watchers] : [],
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
  app.signal.sendNow({ t: 'join', room: app.room, id: app.id, token: app.token, state: myState() });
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
      if (msg.code === 'room-full') {
        leave('full', { max: msg.max });
      } else {
        leave('left');
        toast(t('toast.badRoom'));
      }
      break;
  }
}

function onJoined(msg) {
  const peers = msg.peers || [];
  const present = new Set(peers.map((peer) => peer.id));
  for (const id of [...app.peers.keys()]) if (!present.has(id)) removePeer(id, false);
  const watched = app.watchers.size > 0;
  app.watchers.clear();
  app.signal.ready(false);
  for (const peer of peers) addPeer(peer, true, false);
  setConnected(true);
  if (watched) broadcastState();
  paintStreams();
  layout();
}

function connectPeer(peer, initiator) {
  peer.rtc = new Peer({
    id: peer.id,
    initiator,
    iceServers: app.iceServers,
    local,
    remoteCodec: peer.state.codec,
    send: (data) => app.signal?.send({ t: 'signal', to: peer.id, data }),
    onBound: (rtc) => attachRemote(peer, rtc),
    onState: (connection) => {
      peer.conn = connection;
      paintPeer(peer);
    },
  });
}

function reconnectPeer(peer, state, initiator) {
  peer.rtc?.close();
  Object.assign(peer, { state, conn: 'new', remote: null, inPrev: null, outPrev: null, healthIn: null, healthOut: null, health: null });
  if (app.watchers.delete(peer.id)) {
    retuneEncoders();
    paintSelfStream();
    broadcastState();
  }
  connectPeer(peer, initiator);
  paintPeer(peer);
  syncStreamTile(peer);
  if (peer.watching && peer.streamTile) {
    peer.streamTile.classList.add('is-loading');
    app.signal?.send({ t: 'signal', to: peer.id, data: { type: 'watch', on: true } });
  }
  layout();
}

function addPeer(info, initiator, announce) {
  const state = info.state || {};
  const existing = app.peers.get(info.id);
  if (existing) return reconnectPeer(existing, state, initiator);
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
    healthIn: null,
    healthOut: null,
    health: null,
  };
  app.peers.set(peer.id, peer);
  peer.tile = createUserTile(peer.id, peer);
  app.invite.before(peer.tile);
  paintPeer(peer);
  connectPeer(peer, initiator);
  syncStreamTile(peer);
  if (announce) {
    toast(t('toast.joined', { name: displayName(peer) }));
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
  if (app.watchers.delete(id)) {
    retuneEncoders();
    broadcastState();
  }
  paintStreams();
  if (app.popPeer === peer) closePop();
  if (app.focus && ownerOf(app.focus) === id) setFocus(null);
  if (announce) {
    toast(t('toast.left', { name: displayName(peer) }));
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
    toast(t('toast.sharing', { name: displayName(peer) }));
    app.mixer?.chime('live');
  }
  paintPeer(peer);
  syncStreamTile(peer);
  if (state.name !== before.name) paintStreams();
  layout();
}

function onSignal(from, data) {
  const peer = app.peers.get(from);
  if (!peer || !data) return;
  if (data.type === 'watch') setWatcher(peer, !!data.on);
  else if (data.type === 'quality') setViewerQuality(peer, data.level);
  else peer.rtc.handle(data);
}

function setWatcher(peer, on) {
  const live = on && !!local.screenVideo;
  const changed = live !== app.watchers.has(peer.id);
  if (live) app.watchers.add(peer.id);
  else app.watchers.delete(peer.id);
  peer.rtc.watching = live;
  if (changed) peer.rtc.reduced = false;
  peer.outPrev = null;
  peer.healthOut = null;
  peer.rtc.sync();
  if (changed) retuneEncoders(peer.id);
  paintSelfStream();
  if (changed) broadcastState();
}

function setViewerQuality(peer, level) {
  const reduced = level === 'low';
  if (peer.rtc.reduced === reduced) return;
  peer.rtc.reduced = reduced;
  if (app.watchers.has(peer.id)) peer.rtc.sync();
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
    status: !local.micTrack && app.micBlocked ? t('peer.micBlocked') : '',
  });
  app.selfTile.setAttribute('aria-label', t('peer.you', { name: settings.name }));
}

function paintPeer(peer) {
  if (!peer.tile) return;
  const name = displayName(peer);
  paintUser(peer.tile, {
    name,
    muted: peer.state.muted,
    deafened: peer.state.deafened,
    localMute: peer.localMute,
    status: CONNECTION_LABEL[peer.conn] ? t(CONNECTION_LABEL[peer.conn]) : '',
    weak: peer.conn !== 'connected',
  });
  peer.tile.setAttribute('aria-label', t('peer.options', { name }));
}

function createInviteTile() {
  const el = document.createElement('div');
  el.className = 'tile invite';
  el.dataset.key = 'invite';
  el.innerHTML =
    '<p class="invite-title" data-i18n="invite.title"></p><p class="invite-text" data-i18n="invite.text"></p><button class="invite-link" type="button"><span class="invite-url"></span><span class="invite-copy" data-i18n="invite.copy"></span></button>';
  translate(el);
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
    ${self ? '' : '<button class="cover" type="button"><span class="live" data-i18n="stream.live"></span><span class="cover-name"></span><span class="btn primary sm" data-i18n="stream.watch"></span></button>'}
    <div class="loading"><span class="spinner"></span></div>
    <div class="osd"></div>
    <div class="tag"><span class="live-dot"></span><span class="tag-name"></span><span class="tag-status"></span><span class="viewers" role="group"></span></div>
    <div class="hud">
      ${self ? '' : '<div class="hud-vol"><button class="hud-btn" type="button" data-act="mute-stream"></button><input class="slider" type="range" min="0" max="600" step="1" data-i18n-aria="stream.volume"></div>'}
      <button class="hud-btn" type="button" data-act="fullscreen"></button>
      <button class="hud-btn" type="button" data-act="stop"></button>
    </div>`;
  translate(el);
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
  if (tile.contains(app.tipTarget)) hideTip();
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
  setHudButton(tile, 'fullscreen', full ? 'exitFullscreen' : 'fullscreen', t(full ? 'stream.exitFullscreen' : 'stream.fullscreen'));
  setHudButton(tile, 'stop', 'x', t(self ? 'stream.stopSharing' : 'stream.stopWatching'));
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
  } else if (action === 'switch') {
    if (id === 'me') switchShare();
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
    if (!tile.querySelector('.hud:hover, .tag:hover')) tile.classList.remove('hud-on');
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
  tile.querySelector('.cover').setAttribute('aria-label', t('stream.watchName', { name }));
  tile.querySelector('.tag-name').textContent = name;
  const slider = tile.querySelector('.hud .slider');
  slider.value = String(peer.stream);
  fillSlider(slider);
  const silent = peer.streamMuted || peer.stream === 0;
  setHudButton(tile, 'mute-stream', silent ? 'volumeOff' : 'volume', t(silent ? 'stream.unmute' : 'stream.mute'));
  paintViewers(tile, peerViewers(peer));
  if (app.menuTile === tile) renderStreamMenu(tile);
}

function paintSelfStream() {
  const tile = app.selfStream;
  if (!tile) return;
  tile.style.setProperty('--hue', hue(settings.name));
  tile.querySelector('.tag-name').textContent = t('stream.yours');
  const viewers = viewerList(app.watchers);
  tile.querySelector('.tag-status').textContent = viewers.length ? '' : t('stream.noViewers');
  paintViewers(tile, viewers);
}

function paintStreams() {
  paintSelfStream();
  for (const peer of app.peers.values()) paintPeerStream(peer);
}

function viewerList(ids) {
  const list = [];
  for (const id of new Set(ids)) {
    if (id === app.id) {
      list.push({ key: 'me', name: settings.name, label: t('peer.you', { name: settings.name }) });
      continue;
    }
    const peer = app.peers.get(id);
    if (peer) list.push({ key: id, name: displayName(peer), label: displayName(peer) });
  }
  return list;
}

function peerViewers(peer) {
  const others = (peer.state.viewers || []).filter((id) => id !== app.id);
  return viewerList(peer.watching ? [app.id, ...others] : others);
}

function paintViewers(tile, viewers) {
  const box = tile.querySelector('.viewers');
  const fit = viewers.length > VIEWER_DOTS ? VIEWER_DOTS - 1 : viewers.length;
  const dots = viewers.slice(0, fit);
  const rest = viewers.slice(fit);
  if (rest.length) dots.push({ key: 'more', label: rest.map((v) => v.label).join(', '), text: `+${rest.length}` });
  tile.classList.toggle('has-viewers', viewers.length > 0);
  box.setAttribute('aria-label', t('stream.watching', { count: viewers.length }));
  const signature = JSON.stringify(dots.map((v) => [v.key, v.label]));
  if (box.dataset.signature === signature) return;
  box.dataset.signature = signature;
  const hovered = box.contains(app.tipTarget) ? app.tipTarget.dataset.peer : null;
  box.replaceChildren(...dots.map(createViewer));
  if (!hovered) return;
  const again = [...box.children].find((el) => el.dataset.peer === hovered);
  if (again) showTip(again);
  else hideTip();
}

function createViewer({ key, name, label, text }) {
  const el = document.createElement('span');
  el.className = key === 'more' ? 'viewer more' : 'viewer';
  el.dataset.peer = key;
  el.dataset.label = label;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', label);
  if (name != null) el.style.setProperty('--hue', hue(name));
  el.textContent = text ?? initial(name);
  return el;
}

function showTip(target) {
  const tip = dom.tip;
  const host = document.fullscreenElement?.contains(target) ? document.fullscreenElement : document.body;
  if (tip.parentElement !== host) host.append(tip);
  tip.textContent = target.dataset.label;
  tip.hidden = false;
  app.tipTarget = target;
  placeTip();
}

function placeTip() {
  const target = app.tipTarget;
  if (!target) return;
  const rect = target.getBoundingClientRect();
  if (!target.isConnected || !rect.width) {
    hideTip();
    return;
  }
  const tip = dom.tip;
  const margin = 8;
  const width = tip.offsetWidth;
  const center = rect.left + rect.width / 2;
  const left = Math.round(Math.max(margin, Math.min(center - width / 2, innerWidth - width - margin)));
  tip.style.left = `${left}px`;
  tip.style.top = `${Math.round(rect.bottom + 10)}px`;
  tip.style.setProperty('--arrow', `${Math.round(Math.max(12, Math.min(center - left, width - 12)))}px`);
}

function hideTip() {
  dom.tip.hidden = true;
  app.tipTarget = null;
}

function watch(peer) {
  if (!peer?.state.sharing || !peer.streamTile) return;
  if (!peer.watching) {
    peer.watching = true;
    peer.inPrev = null;
    peer.healthIn = null;
    peer.health = new ViewerGuard();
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
  peer.health = null;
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
  setControl(dom.stripToggle, hidden ? 'chevronUp' : 'chevronDown', t(hidden ? 'strip.show' : 'strip.hide'));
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
    placeTip();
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
  placeTip();
}

async function pickScreen() {
  try {
    return await captureScreen(settings.quality);
  } catch (err) {
    if (err.name !== 'NotAllowedError' && err.name !== 'AbortError') toast(t('toast.shareFailed', { error: err.message }));
    return null;
  }
}

function adoptScreen(stream) {
  const video = stream.getVideoTracks()[0];
  const audio = stream.getAudioTracks()[0] || null;
  video.contentHint = priorityOf(settings.quality).hint;
  if (audio) audio.contentHint = 'music';
  video.addEventListener('ended', () => {
    if (local.screenVideo === video) stopShare();
  });
  Object.assign(local, { screenStream: stream, screenVideo: video, screenAudio: audio, shareAudio: settings.quality.audio });
}

function showPreview() {
  const preview = app.selfStream?.querySelector('video');
  if (!preview) return;
  preview.srcObject = new MediaStream([local.screenVideo]);
  preview.play().catch(() => {});
}

function syncPreview() {
  const preview = app.selfStream?.querySelector('video');
  if (!preview?.srcObject) return;
  if (document.hidden) preview.pause();
  else preview.play().catch(() => {});
}

async function startShare() {
  if (local.screenVideo || !CAN_SHARE || !app.mixer) return;
  closePop();
  const stream = await pickScreen();
  if (!stream) return;
  if (!app.mixer || local.screenVideo) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  adoptScreen(stream);
  app.selfStream = createStreamTile('me:screen', true);
  app.selfTile.after(app.selfStream);
  showPreview();
  paintSelfStream();
  broadcastState();
  renderDock();
  layout();
  app.mixer.chime('live');
  if (settings.quality.audio && !local.screenAudio) toast(t('toast.noShareAudio'));
  await setupLoad('auto');
  if (local.guard?.step > 0) toast(t('toast.loadStart', { quality: stepLabel(local.guard.steps[local.guard.step]) }));
}

async function switchShare() {
  if (!local.screenVideo) return startShare();
  if (app.switching || !app.mixer) return;
  closePop();
  app.switching = true;
  const stream = await pickScreen();
  app.switching = false;
  if (!stream) return;
  if (!app.mixer || !local.screenVideo) {
    stream.getTracks().forEach((t) => t.stop());
    return;
  }
  const previous = local.screenStream;
  adoptScreen(stream);
  showPreview();
  await setupLoad('keep');
  await Promise.all([...app.watchers].map((id) => app.peers.get(id)?.rtc.sync()));
  previous.getTracks().forEach((t) => t.stop());
  if (settings.quality.audio && !local.screenAudio) toast(t('toast.noShareAudio'));
}

function stopShare() {
  if (!local.screenVideo) return;
  local.screenStream.getTracks().forEach((t) => t.stop());
  Object.assign(local, { screenStream: null, screenVideo: null, screenAudio: null, guard: null });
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
  if (key === 'codec' || key === 'resolution' || key === 'fps') {
    const before = local.codec;
    await resolveEncoder();
    if (local.codec !== before) {
      broadcastState();
      for (const peer of app.peers.values()) {
        peer.rtc.applyCodecs();
        peer.rtc.renegotiate();
      }
    }
  }
  const video = local.screenVideo;
  if (!video) return;
  if (key === 'priority') video.contentHint = priorityOf(settings.quality).hint;
  if (key === 'audio') local.shareAudio = settings.quality.audio;
  if (key === 'resolution' || key === 'fps' || key === 'priority') {
    try {
      await video.applyConstraints(videoConstraints(settings.quality));
    } catch (err) {
      console.warn('constraints', err);
    }
    await setupLoad('top');
    return;
  }
  retuneEncoders();
}

async function setupLoad(mode) {
  const video = local.screenVideo;
  if (!video) return;
  const steps = loadSteps(settings.quality, video.getSettings().height);
  let step = 0;
  if (mode === 'keep' && local.guard) step = Math.min(local.guard.step, steps.length - 1);
  else if (mode === 'auto' && isWeakDevice() && !local.hardware) step = lightStep(steps);
  local.guard = new StreamGuard(steps, step);
  await applyLoadStep();
}

async function applyLoadStep() {
  const { guard, screenVideo: video } = local;
  if (!guard || !video) return;
  const constraints = guard.step === 0 ? videoConstraints(settings.quality) : stepConstraints(guard.steps[guard.step]);
  try {
    await video.applyConstraints(constraints);
  } catch (err) {
    console.warn('constraints', err);
  }
  retuneEncoders();
}

async function resolveEncoder() {
  const codec = await resolveCodec(settings.quality);
  local.hardware = await isHardware(codec, settings.quality);
  local.codec = codec;
}

function retuneEncoders(skip) {
  for (const id of app.watchers) if (id !== skip) app.peers.get(id)?.rtc.sync();
}

async function openMic({ restart = false } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    app.micBlocked = true;
    renderDock();
    paintSelf();
    return;
  }
  const seq = ++app.micSeq;
  if (restart) closeMic(local.mic);
  const mode = settings.noiseSuppression;
  const useRnnoise = mode === 'rnnoise' && canDenoise();
  try {
    const stream = await captureMic(settings, mode === 'browser' || (mode === 'rnnoise' && !useRnnoise));
    const mic = await buildMic(stream.getAudioTracks()[0], useRnnoise);
    if (seq !== app.micSeq || !app.mixer) {
      mic.stop();
      return;
    }
    app.micBlocked = false;
    setMic(mic);
  } catch (err) {
    if (seq !== app.micSeq || !app.mixer) return;
    if (restart) setMic(null);
    if (!local.micTrack) {
      app.micBlocked = err.name === 'NotAllowedError' || err.name === 'SecurityError';
      toast(t(app.micBlocked ? 'toast.micBlocked' : 'toast.noMic'));
    }
  }
  renderDock();
  broadcastState();
}

function voiceOptions() {
  return { gain: settings.inputVolume / 100, auto: settings.autoSensitivity, threshold: settings.sensitivity };
}

async function buildMic(raw, useRnnoise) {
  const plain = { raw, track: raw, voice: null, stop: () => raw.stop() };
  if (!canProcess()) return plain;
  let voice;
  try {
    voice = await createVoice(raw, { denoise: useRnnoise, ...voiceOptions() });
  } catch (err) {
    console.warn('voice', err);
    if (useRnnoise) raw.applyConstraints({ noiseSuppression: true }).catch(() => {});
    return plain;
  }
  if (useRnnoise && !voice.denoised) {
    raw.applyConstraints({ noiseSuppression: true }).catch(() => {});
    toast(t('toast.noRnnoise'));
  }
  return {
    raw,
    track: voice.track,
    voice,
    stop() {
      voice.stop();
      raw.stop();
    },
  };
}

function closeMic(mic) {
  if (!mic) return;
  mic.raw.onended = null;
  mic.stop();
}

function setMic(mic) {
  const old = local.mic;
  local.mic = mic || null;
  local.micTrack = mic?.track || null;
  if (old && old !== mic) closeMic(old);
  if (mic) {
    mic.track.enabled = !app.muted && !app.deafened;
    mic.raw.onended = () => {
      if (local.mic !== mic) return;
      setMic(null);
      renderDock();
      broadcastState();
      openMic();
    };
    try {
      app.mixer.add('me', mic.track, { output: false });
    } catch (err) {
      console.warn('meter', err);
    }
  } else {
    app.mixer?.remove('me');
  }
  syncVoicePanel();
  for (const peer of app.peers.values()) peer.rtc.sync();
}

function toggleMute() {
  if (!app.mixer) return;
  if (!local.micTrack) {
    app.muted = false;
    setMicMuted(false);
    renderDock();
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
  setMicMuted(app.muted);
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
  const micLabel = t(!hasMic ? (app.micBlocked ? 'dock.micBlocked' : 'dock.micOn') : micOff ? 'dock.unmute' : 'dock.mute');
  setControl(dom.btnMic, micOff ? 'micOff' : 'mic', micLabel, micOff ? 'off' : '');
  setControl(
    dom.btnDeafen,
    app.deafened ? 'headphonesOff' : 'headphones',
    t(app.deafened ? 'dock.undeafen' : 'dock.deafen'),
    app.deafened ? 'off' : '',
  );
  const sharing = !!local.screenVideo;
  const shareLabel = t(sharing ? 'stream.stopSharing' : 'dock.share');
  setControl(dom.btnShare, sharing ? 'screenOff' : 'screen', shareLabel, sharing ? 'on' : '');
  dom.btnShare.parentElement.hidden = !CAN_SHARE;
  dom.shareGo.textContent = shareLabel;
  dom.shareGo.classList.toggle('danger', sharing);
  dom.shareGo.classList.toggle('primary', !sharing);
  dom.shareSwitch.hidden = !sharing;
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
  dom.grid.addEventListener('pointerover', (event) => {
    const dot = event.target.closest('.viewer');
    if (dot && dot !== app.tipTarget) showTip(dot);
  });
  dom.grid.addEventListener('pointerout', (event) => {
    const dot = event.target.closest('.viewer');
    if (dot && dot === app.tipTarget && !dot.contains(event.relatedTarget)) hideTip();
  });
  dom.grid.addEventListener('scroll', hideTip);
}

function tickLevels() {
  if (!app.mixer) return;
  const now = performance.now();
  const self = app.mixer.peak('me');
  markSpeaking(app.selfTile, 'me', app.muted || app.deafened ? 0 : self, now);
  for (const peer of app.peers.values()) {
    const level = app.mixer.peak(`${peer.id}:mic`);
    markSpeaking(peer.tile, peer.id, peer.state.muted ? 0 : level, now);
  }
  for (const dot of dom.grid.querySelectorAll('.viewer')) dot.classList.toggle('speaking', isSpeaking(dot.dataset.peer, now));
}

function markSpeaking(tile, key, level, now) {
  if (!tile) return;
  if (level > SPEAK_LEVEL) app.loud.set(key, now);
  tile.classList.toggle('speaking', isSpeaking(key, now));
}

function isSpeaking(key, now) {
  return now - (app.loud.get(key) ?? -Infinity) < SPEAK_HOLD;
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

async function tickHealth() {
  if (app.healthBusy || !app.mixer) return;
  app.healthBusy = true;
  try {
    await checkViewing();
    await checkStreaming();
  } catch (err) {
    console.warn('health', err);
  } finally {
    app.healthBusy = false;
  }
}

async function checkViewing() {
  for (const peer of app.peers.values()) {
    if (!peer.watching || !peer.rtc?.rx) continue;
    const result = await readInbound(peer.rtc.rx.video.receiver, peer.healthIn);
    if (!peer.watching) continue;
    peer.healthIn = result.previous;
    peer.health ??= new ViewerGuard();
    const level = peer.health.update(result.data);
    if (level) app.signal?.send({ t: 'signal', to: peer.id, data: { type: 'quality', level } });
  }
}

async function checkStreaming() {
  const guard = local.guard;
  if (!guard || !local.screenVideo || !app.watchers.size) return;
  const samples = [];
  for (const id of app.watchers) {
    const peer = app.peers.get(id);
    if (!peer?.rtc.tx) continue;
    const result = await readOutbound(peer.rtc.tx.video.sender, peer.healthOut);
    peer.healthOut = result.previous;
    if (result.data) samples.push(result.data);
  }
  if (local.guard !== guard) return;
  const before = guard.step;
  const step = guard.update(samples, Date.now());
  if (step === null) return;
  await applyLoadStep();
  if (step > before) toast(t('toast.loadDown', { quality: stepLabel(guard.steps[step]) }));
}

function inboundRows(d) {
  if (!d) return [];
  const rows = [];
  if (d.width) rows.push([t('share.resolution'), `${d.width}×${d.height}`]);
  if (d.fps != null) rows.push([t('share.fps'), `${Math.round(d.fps)} fps`]);
  if (d.kbps != null) rows.push([t('share.bitrate'), mbps(d.kbps)]);
  if (d.codec) rows.push([t('share.codec'), d.hardware ? t('stats.gpuDecode', { codec: d.codec }) : d.codec]);
  if (d.loss != null) rows.push([t('stats.loss'), `${number(d.loss, 1)}%`]);
  if (d.jitter != null) rows.push([t('stats.jitter'), `${Math.round(d.jitter)} ms`]);
  if (d.freezes) rows.push([t('stats.freezes'), String(d.freezes)]);
  return rows;
}

async function outboundRows() {
  const s = local.screenVideo.getSettings();
  const rows = [[t('stats.capture'), t('stats.captureValue', { width: s.width, height: s.height, fps: Math.round(s.frameRate || 0) })]];
  let encoderShown = false;
  for (const id of app.watchers) {
    const peer = app.peers.get(id);
    if (!peer?.rtc.tx) continue;
    const result = await readOutbound(peer.rtc.tx.video.sender, peer.outPrev);
    peer.outPrev = result.previous;
    const d = result.data;
    if (!d) continue;
    if (!encoderShown && d.codec) {
      const where = d.hardware === true ? 'stats.onGpu' : d.hardware === false ? 'stats.onCpu' : null;
      rows.push([t('stats.encoder'), where ? t(where, { codec: d.codec }) : d.codec]);
      encoderShown = true;
    }
    const parts = [];
    if (d.fps != null) parts.push(`${Math.round(d.fps)} fps`);
    if (d.kbps != null) parts.push(mbps(d.kbps));
    if (d.width) parts.push(`${d.width}×${d.height}`);
    if (d.limit && d.limit !== 'none') {
      parts.push(t('stats.limitedBy', { reason: LIMITS.includes(d.limit) ? t(`stats.${d.limit}`) : d.limit }));
    }
    rows.push([displayName(peer), parts.join(', ') || t('stats.starting')]);
  }
  if (!app.watchers.size) rows.push([t('stats.viewers'), t('stats.noneYet')]);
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
    new Option(t('share.auto', { value: `${number(auto / 1000, 1, 0)} Mb/s` }), 'auto'),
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
  dom.shareWindowHint.textContent = t(local.screenVideo ? 'share.windowHintNext' : 'share.windowHint');
}

async function renderCodecs() {
  const token = ++app.codecRender;
  const q = settings.quality;
  const list = sendCodecs();
  const hardware = await Promise.all(list.map((mime) => isHardware(mime, q)));
  const resolved = await resolveCodec({ ...q, codec: 'auto' });
  if (token !== app.codecRender) return;
  dom.shareCodec.replaceChildren(
    new Option(t('share.auto', { value: CODEC_LABEL[resolved] || 'H.264' }), 'auto'),
    ...list.map((mime, i) => new Option(hardware[i] ? t('share.hardware', { codec: CODEC_LABEL[mime] }) : CODEC_LABEL[mime], mime)),
  );
  dom.shareCodec.value = list.includes(q.codec) ? q.codec : 'auto';
  const active = q.codec !== 'auto' && list.includes(q.codec) ? q.codec : resolved;
  const codec = CODEC_LABEL[active] || t('share.thisCodec');
  dom.codecHint.textContent = t(hardware[list.indexOf(active)] ? 'share.gpuHint' : 'share.cpuHint', { codec });
}

function selectTab(tabs, name, focus = false) {
  for (const tab of tabs) {
    const on = tab.dataset.tab === name;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !on;
    if (on && focus) tab.focus();
  }
}

function bindTabs(tabs, onSelect) {
  const steps = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
  for (const tab of tabs) {
    tab.addEventListener('click', () => onSelect(tab.dataset.tab));
    tab.addEventListener('keydown', (event) => {
      const step = steps[event.key];
      if (!step) return;
      event.preventDefault();
      onSelect(tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length].dataset.tab, true);
    });
  }
}

function bindSharePop() {
  bindTabs(dom.shareTabs, (name, focus) => selectTab(dom.shareTabs, name, focus));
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
  dom.shareSwitch.addEventListener('click', switchShare);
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
  item.innerHTML = `${icon(glyph)}<span class="menu-label">${escapeHtml(label)}</span>`;
  item.dataset.label = label;
}

function renderStreamMenu(tile) {
  const key = tile.dataset.key;
  const self = ownerOf(key) === 'me';
  const peer = self ? null : app.peers.get(ownerOf(key));
  const watching = self || !!peer?.watching;
  const focused = app.focus === key;
  const full = document.fullscreenElement === tile;
  dom.menuName.textContent = self ? t('stream.yours') : t('stream.ofName', { name: displayName(peer) });
  dom.menuAudio.hidden = !peer;
  if (peer) {
    dom.menuVolume.value = String(peer.stream);
    fillSlider(dom.menuVolume);
    dom.menuValue.textContent = `${peer.stream}%`;
    dom.menuMute.checked = peer.streamMuted || peer.stream === 0;
  }
  dom.menuView.hidden = !watching;
  dom.menuStats.checked = settings.showStats;
  setMenuItem('focus', focused ? 'shrink' : 'expand', t(focused ? 'stream.backToGrid' : 'stream.focus'), !full);
  setMenuItem('fullscreen', full ? 'exitFullscreen' : 'fullscreen', t(full ? 'stream.exitFullscreen' : 'stream.fullscreen'), true);
  setMenuItem('switch', 'swap', t('stream.switchSource'), self);
  setMenuItem('watch', 'play', t('stream.watch'), !watching);
  setMenuItem('stop', 'x', t(self ? 'stream.stopSharing' : 'stream.stopWatching'), watching);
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
  renderLanguageSettings();
  renderVoiceSettings();
  setSettingsTab(app.settingsTab);
  refreshDevices();
  dom.settings.showModal();
  dom.setTabs.find((tab) => tab.dataset.tab === app.settingsTab)?.focus();
  syncVoicePanel();
}

function setSettingsTab(name, focus = false) {
  app.settingsTab = name;
  selectTab(dom.setTabs, name, focus);
  syncVoicePanel();
}

const dbPercent = (db) => `${Math.min(100, Math.max(0, db + 100))}%`;
const dbLabel = (db) => `${db < 0 ? '−' : ''}${Math.abs(Math.round(db))} dB`;

function renderVoiceSettings() {
  const processing = canProcess();
  dom.setInVolume.value = String(settings.inputVolume);
  dom.setInVolume.disabled = !processing;
  dom.setOutVolume.value = String(settings.outputVolume);
  for (const [slider, output] of [
    [dom.setInVolume, dom.setInValue],
    [dom.setOutVolume, dom.setOutValue],
  ]) {
    fillSlider(slider);
    output.textContent = `${slider.value}%`;
  }
  dom.setAuto.checked = settings.autoSensitivity;
  dom.setAuto.disabled = !processing;
  dom.setThreshold.value = String(settings.sensitivity);
  renderSensitivity();
  for (const button of dom.setNs.querySelectorAll('button')) {
    const on = button.dataset.value === settings.noiseSuppression;
    button.classList.toggle('on', on);
    button.setAttribute('aria-checked', String(on));
    button.tabIndex = on ? 0 : -1;
    button.disabled = button.dataset.value === 'rnnoise' && !canDenoise();
  }
  dom.setNsHint.textContent = t(`noise.${settings.noiseSuppression}`);
  dom.setEc.checked = settings.echoCancellation;
  dom.setAgc.checked = settings.autoGainControl;
}

function renderSensitivity() {
  const auto = settings.autoSensitivity;
  dom.setSens.classList.toggle('auto', auto);
  dom.setThreshold.disabled = auto || !canProcess();
  if (!auto) dom.setSens.style.setProperty('--t', dbPercent(settings.sensitivity));
  dom.setThresholdValue.textContent = auto ? t('settings.auto') : dbLabel(settings.sensitivity);
  dom.setSensHint.textContent = t(
    !canProcess() ? 'settings.sensUnsupported' : auto ? 'settings.sensAutoHint' : 'settings.sensManualHint',
  );
}

function paintLevel(data) {
  dom.setSens.style.setProperty('--level', data ? dbPercent(data.level) : '0%');
  if (data && settings.autoSensitivity) dom.setSens.style.setProperty('--t', dbPercent(data.threshold));
  dom.setSens.classList.toggle('open', !!data?.open);
}

function syncVoicePanel() {
  const visible = dom.settings.open && app.settingsTab === 'voice';
  const voice = local.mic?.voice || null;
  const listen = visible ? voice : null;
  if (app.listened !== listen) {
    app.listened?.listen(null);
    listen?.listen(paintLevel);
    app.listened = listen;
    if (!listen) paintLevel(null);
  }
  if (!dom.settings.open || !voice) app.testing = false;
  const echo = app.testing ? voice : null;
  if (app.echoing !== echo) {
    app.echoing?.stopEcho();
    app.mixer?.remove('echo');
    if (echo && app.mixer) app.mixer.add('echo', echo.echoTrack(), { bus: 'monitor' });
    app.echoing = echo;
  }
  dom.setTest.disabled = !voice;
  dom.setTest.setAttribute('aria-pressed', String(app.testing));
  dom.setTest.textContent = t(app.testing ? 'settings.stopCheck' : 'settings.check');
}

function setVoice(options) {
  local.mic?.voice?.set(options);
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
    new Option(t('settings.systemDefault'), ''),
    ...devices.map((d, i) => new Option(d.label || t('settings.device', { n: i + 1 }), d.deviceId)),
  );
  select.value = devices.some((d) => d.deviceId === current) ? current : '';
}

function bindSettings() {
  dom.settingsClose.addEventListener('click', () => dom.settings.close());
  dom.settings.addEventListener('close', () => {
    app.testing = false;
    syncVoicePanel();
  });
  bindTabs(dom.setTabs, setSettingsTab);
  closeOnBackdrop(dom.settings);
  dom.setName.addEventListener('change', () => {
    const name = dom.setName.value.trim();
    if (!name) {
      dom.setName.value = settings.name;
      return;
    }
    settings.name = name;
    dom.name.value = name;
    saveSettings(settings);
    paintStreams();
    broadcastState();
  });
  dom.setLanguage.addEventListener('change', () => {
    settings.language = dom.setLanguage.value;
    saveSettings(settings);
    applyLanguage();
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
  dom.setInVolume.addEventListener('input', () => {
    settings.inputVolume = sliderVolume(dom.setInVolume);
    fillSlider(dom.setInVolume);
    dom.setInValue.textContent = `${settings.inputVolume}%`;
    setVoice({ gain: settings.inputVolume / 100 });
  });
  dom.setOutVolume.addEventListener('input', () => {
    settings.outputVolume = sliderVolume(dom.setOutVolume);
    fillSlider(dom.setOutVolume);
    dom.setOutValue.textContent = `${settings.outputVolume}%`;
    app.mixer?.setOutputVolume(settings.outputVolume / 100);
  });
  dom.setThreshold.addEventListener('input', () => {
    settings.sensitivity = Number(dom.setThreshold.value);
    renderSensitivity();
    setVoice({ threshold: settings.sensitivity });
  });
  for (const input of [dom.setInVolume, dom.setOutVolume, dom.setThreshold]) {
    input.addEventListener('change', () => saveSettings(settings));
  }
  dom.setAuto.addEventListener('change', () => {
    settings.autoSensitivity = dom.setAuto.checked;
    saveSettings(settings);
    renderSensitivity();
    setVoice({ auto: settings.autoSensitivity, threshold: settings.sensitivity });
  });
  dom.setTest.addEventListener('click', () => {
    app.testing = !app.testing;
    app.mixer?.resume();
    syncVoicePanel();
  });
  dom.setNs.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    if (!button || button.disabled) return;
    pickNoise(button.dataset.value);
  });
  dom.setNs.addEventListener('keydown', (event) => {
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const buttons = [...dom.setNs.querySelectorAll('button:not(:disabled)')];
    const index = buttons.findIndex((b) => b.dataset.value === settings.noiseSuppression);
    const next = buttons[(index + step + buttons.length) % buttons.length];
    pickNoise(next.dataset.value);
    next.focus();
  });
  for (const [input, key] of [
    [dom.setEc, 'echoCancellation'],
    [dom.setAgc, 'autoGainControl'],
  ]) {
    input.addEventListener('change', () => {
      settings[key] = input.checked;
      saveSettings(settings);
      if (app.mixer) openMic({ restart: true });
    });
  }
}

function renderLanguageSettings() {
  dom.setLanguage.replaceChildren(
    new Option(t('settings.languageAuto', { language: LANGUAGES[systemLanguage()] }), 'auto'),
    ...Object.entries(LANGUAGES).map(([code, label]) => new Option(label, code)),
  );
  dom.setLanguage.value = settings.language;
}

function closeOnBackdrop(dialog) {
  dialog.addEventListener('click', (event) => {
    const box = dialog.getBoundingClientRect();
    const outside =
      event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom;
    if (outside && event.target === dialog) dialog.close();
  });
}

function openNews() {
  if (settings.news === NEWS.id) return;
  renderNews();
  dom.news.showModal();
}

function renderNews() {
  const notes = NEWS.notes[language()] ?? NEWS.notes.en;
  dom.newsDate.dateTime = NEWS.id;
  dom.newsDate.textContent = longDate(new Date(`${NEWS.id}T12:00:00`));
  dom.newsIntro.textContent = notes.intro;
  const sections = NEWS_SECTIONS.filter((kind) => notes.sections[kind]?.length);
  dom.newsList.replaceChildren(...sections.map((kind) => createNewsSection(kind, notes.sections[kind])));
}

function createNewsSection(kind, items) {
  const section = document.createElement('section');
  section.className = `news-section ${kind}`;
  const head = document.createElement('h3');
  head.textContent = t(`news.${kind}`);
  const list = document.createElement('ul');
  for (const { title, text } of items) {
    const item = document.createElement('li');
    const lead = document.createElement('strong');
    lead.textContent = title;
    item.append(lead, ' ', text);
    list.append(item);
  }
  section.append(head, list);
  return section;
}

function bindNews() {
  dom.newsClose.addEventListener('click', () => dom.news.close());
  dom.newsOk.addEventListener('click', () => dom.news.close());
  closeOnBackdrop(dom.news);
  dom.news.addEventListener('close', () => {
    settings.news = NEWS.id;
    saveSettings(settings);
  });
}

function applyLanguage() {
  setLanguage(settings.language);
  translate();
  if (dom.news.open) renderNews();
  if (dom.room.hidden) {
    paintLobby();
    return;
  }
  renderDock();
  paintSelf();
  paintSelfStream();
  for (const peer of app.peers.values()) {
    paintPeer(peer);
    paintPeerStream(peer);
  }
  for (const tile of dom.grid.querySelectorAll('.tile.stream')) paintHud(tile);
  setStripHidden(app.stripHidden);
  if (app.pop === dom.sharePop) renderSharePop();
  if (app.menuTile) renderStreamMenu(app.menuTile);
  if (dom.settings.open) {
    renderLanguageSettings();
    renderVoiceSettings();
    syncVoicePanel();
    refreshDevices();
  }
  tickStats();
}

function pickNoise(mode) {
  if (mode === settings.noiseSuppression) return;
  settings.noiseSuppression = mode;
  saveSettings(settings);
  renderVoiceSettings();
  if (app.mixer) openMic({ restart: true });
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
  toast(t('invite.copied'));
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
  if (event.repeat || dom.room.hidden || dom.settings.open || dom.news.open || event.ctrlKey || event.metaKey || event.altKey) return;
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
  document.addEventListener('visibilitychange', syncPreview);
  document.addEventListener('fullscreenchange', () => {
    if (app.pop === dom.streamMenu) closePop();
    hideTip();
    for (const tile of dom.grid.querySelectorAll('.tile.stream')) paintHud(tile);
  });
  window.addEventListener('resize', closePop);
  window.addEventListener('languagechange', () => {
    if (settings.language === 'auto') applyLanguage();
    else if (dom.settings.open) renderLanguageSettings();
  });
  window.addEventListener('pagehide', () => app.signal?.sendNow({ t: 'leave' }));
  navigator.mediaDevices?.addEventListener?.('devicechange', () => {
    if (dom.settings.open) refreshDevices();
  });
}

init();
