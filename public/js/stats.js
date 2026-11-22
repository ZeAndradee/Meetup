const NAMES = { H264: 'H.264', H265: 'H.265', AV1: 'AV1', VP9: 'VP9', VP8: 'VP8' };

function codecName(codec) {
  if (!codec?.mimeType) return null;
  const raw = codec.mimeType.split('/')[1].toUpperCase();
  return NAMES[raw] || raw;
}

function rate(current, previous, key) {
  if (!previous || previous[key] == null || current[key] == null) return null;
  const elapsed = current.timestamp - previous.timestamp;
  if (elapsed <= 0) return null;
  return ((current[key] - previous[key]) * 8) / elapsed;
}

function delta(current, previous, key) {
  if (!previous || previous[key] == null || current[key] == null) return null;
  return current[key] - previous[key];
}

function perFrame(current, previous, timeKey, frameKey) {
  const frames = delta(current, previous, frameKey);
  const time = delta(current, previous, timeKey);
  return frames > 0 && time != null ? (time / frames) * 1000 : null;
}

function dropRatio(current, previous) {
  const received = delta(current, previous, 'framesReceived');
  const dropped = delta(current, previous, 'framesDropped');
  return received > 0 && dropped != null ? Math.max(0, dropped / received) : null;
}

function lossPercent(current, previous) {
  if (!previous) return null;
  const lost = (current.packetsLost ?? 0) - (previous.packetsLost ?? 0);
  const received = (current.packetsReceived ?? 0) - (previous.packetsReceived ?? 0);
  const total = lost + received;
  return total > 0 ? Math.max(0, (lost / total) * 100) : 0;
}

export async function readInbound(receiver, previous) {
  const report = await receiver.getStats();
  let rtp = null;
  report.forEach((s) => {
    if (s.type === 'inbound-rtp' && s.kind === 'video') rtp = s;
  });
  if (!rtp) return { data: null, previous };
  return {
    data: {
      width: rtp.frameWidth,
      height: rtp.frameHeight,
      fps: rtp.framesPerSecond,
      kbps: rate(rtp, previous, 'bytesReceived'),
      codec: codecName(rtp.codecId ? report.get(rtp.codecId) : null),
      hardware: rtp.powerEfficientDecoder,
      loss: lossPercent(rtp, previous),
      jitter: rtp.jitter != null ? rtp.jitter * 1000 : null,
      freezes: rtp.freezeCount,
      newFreezes: delta(rtp, previous, 'freezeCount'),
      decodeMs: perFrame(rtp, previous, 'totalDecodeTime', 'framesDecoded'),
      dropRatio: dropRatio(rtp, previous),
    },
    previous: rtp,
  };
}

export async function readOutbound(sender, previous) {
  const report = await sender.getStats();
  let rtp = null;
  let remote = null;
  report.forEach((s) => {
    if (s.type === 'outbound-rtp' && s.kind === 'video') rtp = s;
    if (s.type === 'remote-inbound-rtp' && s.kind === 'video') remote = s;
  });
  if (!rtp) return { data: null, previous };
  return {
    data: {
      width: rtp.frameWidth,
      height: rtp.frameHeight,
      fps: rtp.framesPerSecond,
      kbps: rate(rtp, previous, 'bytesSent'),
      codec: codecName(rtp.codecId ? report.get(rtp.codecId) : null),
      encoder: rtp.encoderImplementation,
      hardware: rtp.powerEfficientEncoder,
      limit: rtp.qualityLimitationReason,
      encodeMs: perFrame(rtp, previous, 'totalEncodeTime', 'framesEncoded'),
      rtt: remote?.roundTripTime != null ? remote.roundTripTime * 1000 : null,
    },
    previous: rtp,
  };
}
