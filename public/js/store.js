const SETTINGS_KEY = 'meetup.settings';
const PEOPLE_KEY = 'meetup.people';

const DEFAULTS = {
  name: '',
  language: 'auto',
  micMuted: true,
  micId: '',
  speakerId: '',
  noiseSuppression: (navigator.hardwareConcurrency || 8) <= 4 ? 'browser' : 'rnnoise',
  echoCancellation: true,
  autoGainControl: true,
  inputVolume: 100,
  outputVolume: 100,
  autoSensitivity: true,
  sensitivity: -50,
  showStats: false,
  news: '',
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

const NOISE_MODES = ['rnnoise', 'browser', 'off'];
const LANGUAGE_CHOICES = ['auto', 'en', 'pt', 'es'];

const RANGES = {
  inputVolume: [0, 200],
  outputVolume: [0, 200],
  sensitivity: [-100, 0],
};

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
  const result = { ...DEFAULTS, ...saved, quality };
  if (result.noiseSuppression === false) result.noiseSuppression = 'off';
  if (!NOISE_MODES.includes(result.noiseSuppression)) result.noiseSuppression = DEFAULTS.noiseSuppression;
  for (const [key, [min, max]] of Object.entries(RANGES)) {
    const value = Number(result[key]);
    result[key] = Number.isFinite(value) ? Math.round(Math.min(max, Math.max(min, value))) : DEFAULTS[key];
  }
  result.autoSensitivity = result.autoSensitivity !== false;
  result.micMuted = result.micMuted !== false;
  if (!LANGUAGE_CHOICES.includes(result.language)) result.language = DEFAULTS.language;
  if (typeof result.news !== 'string') result.news = DEFAULTS.news;
  return result;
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
