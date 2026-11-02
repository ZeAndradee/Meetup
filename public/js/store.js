const SETTINGS_KEY = 'meetup.settings';
const PEOPLE_KEY = 'meetup.people';

const DEFAULTS = {
  name: '',
  micId: '',
  speakerId: '',
  noiseSuppression: true,
  echoCancellation: true,
  autoGainControl: true,
  showStats: false,
  quality: {
    resolution: '1080',
    fps: 60,
    bitrate: 'auto',
    codec: 'auto',
    priority: 'quality',
    audio: true,
    windowAudio: true,
  },
};

function read(key) {
  try {
    return JSON.parse(localStorage.getItem(key)) || {};
  } catch {
    return {};
  }
}

function write(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

const CHOICES = {
  resolution: ['720', '1080', '1440', 'source'],
  fps: [30, 60],
  priority: ['quality', 'resolution', 'framerate'],
};

export function loadSettings() {
  const saved = read(SETTINGS_KEY);
  const quality = { ...DEFAULTS.quality, ...(saved.quality || {}) };
  for (const [key, allowed] of Object.entries(CHOICES)) {
    if (!allowed.includes(quality[key])) quality[key] = DEFAULTS.quality[key];
  }
  return { ...DEFAULTS, ...saved, quality };
}

export function saveSettings(settings) {
  write(SETTINGS_KEY, settings);
}

const personKey = (name) => String(name || '').trim().toLowerCase();

export function loadPerson(name) {
  const saved = read(PEOPLE_KEY)[personKey(name)] || {};
  return { voice: saved.voice ?? 100, stream: saved.stream ?? 100, muted: !!saved.muted };
}

export function savePerson(name, data) {
  const key = personKey(name);
  if (!key) return;
  const all = read(PEOPLE_KEY);
  all[key] = data;
  write(PEOPLE_KEY, all);
}
