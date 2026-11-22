export const CODEC_LABEL = {
  'video/H264': 'H.264',
  'video/AV1': 'AV1',
  'video/VP9': 'VP9',
  'video/VP8': 'VP8',
  'video/H265': 'H.265',
};

export const BITRATES = [3000, 5000, 8000, 12000, 16000, 25000, 40000];

export const PRIORITY = {
  quality: { degradation: 'balanced', fallback: 'maintain-framerate', hint: 'motion' },
  resolution: { degradation: 'maintain-framerate', fallback: 'maintain-framerate', hint: 'motion' },
  framerate: { degradation: 'maintain-resolution', fallback: 'maintain-resolution', hint: 'detail' },
};

const RESOLUTION = { 720: [1280, 720], 1080: [1920, 1080], 1440: [2560, 1440] };
const AUTO_KBPS = { 720: [3500, 5000], 1080: [6000, 9000], 1440: [9000, 14000], source: [12000, 20000] };
const FALLBACK_ORDER = ['video/h264', 'video/vp9', 'video/vp8', 'video/av1', 'video/h265'];
const PIXEL_BUDGET = { software: 1920 * 1080 * 60, hardware: 1920 * 1080 * 60 * 2 };
const MIN_FPS = 15;
const SOURCE_MAX_HEIGHT = 1440;
const REDUCED = { scale: 1.5, fps: 30 };
const hardwareCache = new Map();

export function priorityOf(quality) {
  return PRIORITY[quality.priority] || PRIORITY.quality;
}

export function encoderLoad(quality, source, viewers, hardware, reduced) {
  const width = source?.width || 1920;
  const height = source?.height || 1080;
  const pixels = width * height;
  let fps = Math.min(quality.fps, source?.frameRate || quality.fps);
  if (reduced) fps = Math.min(fps, REDUCED.fps);
  const budget = PIXEL_BUDGET[hardware ? 'hardware' : 'software'] / Math.max(1, viewers);
  if (pixels * fps > budget && quality.priority === 'framerate') fps = Math.max(MIN_FPS, Math.floor(budget / pixels));
  let scale = Math.max(1, Math.sqrt((pixels * fps) / budget));
  if (reduced) scale = Math.max(scale, REDUCED.scale);
  return { scale: Math.ceil(scale * 100) / 100, fps };
}

export function targetBitrate(quality) {
  const fixed = Number(quality.bitrate);
  if (quality.bitrate !== 'auto' && fixed > 0) return fixed;
  const pair = AUTO_KBPS[quality.resolution] || AUTO_KBPS[1080];
  return quality.fps >= 60 ? pair[1] : pair[0];
}

export function videoConstraints(quality) {
  const constraints = { frameRate: { ideal: quality.fps, max: quality.fps } };
  const size = RESOLUTION[quality.resolution];
  if (size) {
    constraints.width = { max: size[0] };
    constraints.height = { max: size[1] };
  } else {
    constraints.height = { max: SOURCE_MAX_HEIGHT };
  }
  return constraints;
}

export function captureScreen(quality) {
  const audio = quality.audio
    ? {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 2,
        sampleRate: 48000,
        suppressLocalAudioPlayback: false,
        restrictOwnAudio: true,
      }
    : false;
  const options = {
    video: videoConstraints(quality),
    audio,
    systemAudio: quality.audio ? 'include' : 'exclude',
    selfBrowserSurface: 'exclude',
    surfaceSwitching: 'include',
    monitorTypeSurfaces: 'include',
  };
  if (quality.audio && quality.windowAudio) options.windowAudio = 'window';
  return navigator.mediaDevices.getDisplayMedia(options);
}

export async function captureMic(settings, browserNoiseSuppression) {
  const base = {
    echoCancellation: settings.echoCancellation,
    noiseSuppression: browserNoiseSuppression,
    autoGainControl: settings.autoGainControl,
    channelCount: 1,
  };
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: settings.micId ? { ...base, deviceId: { exact: settings.micId } } : base,
    });
  } catch (err) {
    if (settings.micId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      return navigator.mediaDevices.getUserMedia({ audio: base });
    }
    throw err;
  }
}

export function sendCodecs() {
  const codecs = window.RTCRtpSender?.getCapabilities?.('video')?.codecs || [];
  const available = new Set(codecs.map((c) => c.mimeType.toLowerCase()));
  return Object.keys(CODEC_LABEL).filter((mime) => available.has(mime.toLowerCase()));
}

export function isHardware(mime, quality) {
  if (!navigator.mediaCapabilities?.encodingInfo) return Promise.resolve(false);
  const [width, height] = RESOLUTION[quality.resolution] || [1920, 1080];
  const key = `${mime}|${width}|${quality.fps}`;
  if (!hardwareCache.has(key)) {
    const query = navigator.mediaCapabilities
      .encodingInfo({
        type: 'webrtc',
        video: { contentType: mime, width, height, bitrate: targetBitrate(quality) * 1000, framerate: quality.fps },
      })
      .then((info) => !!(info.supported && info.powerEfficient))
      .catch(() => false);
    hardwareCache.set(key, query);
  }
  return hardwareCache.get(key);
}

export async function resolveCodec(quality) {
  const list = sendCodecs();
  if (quality.codec !== 'auto' && list.includes(quality.codec)) return quality.codec;
  if (list.includes('video/VP9')) return 'video/VP9';
  for (const mime of ['video/AV1', 'video/H265', 'video/H264', 'video/VP9']) {
    if (list.includes(mime) && (await isHardware(mime, quality))) return mime;
  }
  if (list.includes('video/H264')) return 'video/H264';
  return list[0] || 'video/VP8';
}

export function codecOrder(mime) {
  const codecs = window.RTCRtpReceiver?.getCapabilities?.('video')?.codecs;
  if (!codecs?.length) return null;
  const wanted = mime.toLowerCase();
  const rank = (codec) => {
    const type = codec.mimeType.toLowerCase();
    if (type === wanted) return 0;
    const index = FALLBACK_ORDER.indexOf(type);
    return index < 0 ? 99 : index + 1;
  };
  return codecs
    .map((codec, index) => ({ codec, index, rank: rank(codec) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.codec);
}
