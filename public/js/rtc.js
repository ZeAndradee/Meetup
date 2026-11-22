import { mungeSdp } from './sdp.js';
import { codecOrder } from './media.js';

const VOICE = { kind: 'audio', codec: 'opus', params: { maxaveragebitrate: 64000, useinbandfec: 1 } };
const MUSIC = {
  kind: 'audio',
  codec: 'opus',
  params: { stereo: 1, 'sprop-stereo': 1, maxaveragebitrate: 160000, useinbandfec: 1 },
};

function prefer(transceiver, mime) {
  if (!mime || typeof transceiver.setCodecPreferences !== 'function') return;
  const codecs = codecOrder(mime);
  if (!codecs?.length) return;
  try {
    transceiver.setCodecPreferences(codecs);
  } catch (err) {
    console.warn('codec preferences', err);
  }
}

export class Peer {
  constructor({ id, initiator, iceServers, local, remoteCodec, send, onBound, onState }) {
    this.id = id;
    this.initiator = initiator;
    this.polite = !initiator;
    this.local = local;
    this.remoteCodec = remoteCodec || null;
    this.send = send;
    this.onBound = onBound;
    this.onState = onState;
    this.watching = false;
    this.reduced = false;
    this.makingOffer = false;
    this.ignoreOffer = false;
    this.wantOffer = false;
    this.closed = false;
    this.tx = null;
    this.rx = null;
    this.remote = null;
    this.inbox = Promise.resolve();
    this.outbox = Promise.resolve();
    this.restartTimer = null;

    this.pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
    this.pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.send({ type: 'candidate', candidate: candidate.toJSON() });
    };
    this.pc.onnegotiationneeded = () => this.negotiate();
    this.pc.onconnectionstatechange = () => this.connectionChanged();

    if (initiator) {
      const kinds = ['audio', 'video', 'audio'];
      this.bind([
        ...kinds.map((kind) => this.pc.addTransceiver(kind, { direction: 'sendonly' })),
        ...kinds.map((kind) => this.pc.addTransceiver(kind, { direction: 'recvonly' })),
      ]);
    }
  }

  bind(list) {
    if (list.length < 6) throw new Error(`Expected 6 transceivers, got ${list.length}`);
    const mine = this.initiator ? list.slice(0, 3) : list.slice(3, 6);
    const theirs = this.initiator ? list.slice(3, 6) : list.slice(0, 3);
    for (const t of mine) t.direction = 'sendonly';
    for (const t of theirs) t.direction = 'recvonly';
    this.tx = { mic: mine[0], video: mine[1], audio: mine[2] };
    this.rx = { mic: theirs[0], video: theirs[1], audio: theirs[2] };
    this.remote = {
      mic: this.rx.mic.receiver.track,
      video: this.rx.video.receiver.track,
      audio: this.rx.audio.receiver.track,
    };
    this.applyCodecs();
    this.onBound?.(this);
    this.sync();
  }

  get live() {
    return this.watching && !!this.local.screenVideo;
  }

  applyCodecs() {
    if (!this.tx) return;
    prefer(this.tx.video, this.local.codec);
    prefer(this.rx.video, this.remoteCodec);
  }

  setRemoteCodec(mime) {
    if (mime === this.remoteCodec) return;
    this.remoteCodec = mime;
    this.applyCodecs();
  }

  sync() {
    this.outbox = this.outbox.then(() => this.pushTracks()).catch((err) => console.warn('sync', err));
    return this.outbox;
  }

  async pushTracks() {
    if (!this.tx || this.closed) return;
    const local = this.local;
    const live = this.live;
    await this.tx.mic.sender.replaceTrack(local.micTrack || null);
    await this.tx.video.sender.replaceTrack(live ? local.screenVideo : null);
    await this.tx.audio.sender.replaceTrack(live && local.shareAudio ? local.screenAudio || null : null);
    if (live) await this.applyVideoParams();
  }

  async applyVideoParams() {
    if (!this.tx || this.closed) return;
    const sender = this.tx.video.sender;
    const params = sender.getParameters();
    if (!params.encodings?.length) return;
    const target = this.local.encoding(this);
    const encoding = params.encodings[0];
    encoding.active = true;
    encoding.maxBitrate = target.maxBitrate;
    encoding.maxFramerate = target.maxFramerate;
    encoding.scaleResolutionDownBy = target.scale;
    encoding.priority = 'high';
    encoding.networkPriority = 'high';
    params.degradationPreference = target.degradation;
    try {
      await sender.setParameters(params);
    } catch {
      const retry = sender.getParameters();
      if (!retry.encodings?.length) return;
      Object.assign(retry.encodings[0], {
        active: true,
        maxBitrate: target.maxBitrate,
        maxFramerate: target.maxFramerate,
        scaleResolutionDownBy: target.scale,
      });
      retry.degradationPreference = target.fallback;
      try {
        await sender.setParameters(retry);
      } catch (inner) {
        console.warn('encoder parameters', inner);
      }
    }
  }

  edits(remote) {
    const edits = [VOICE, null, MUSIC, VOICE, null, MUSIC];
    if (remote) {
      const bwe = this.local.bwe();
      edits[this.initiator ? 1 : 4] = {
        kind: 'video',
        params: { 'x-google-start-bitrate': bwe.start, 'x-google-min-bitrate': bwe.min },
      };
    }
    return edits;
  }

  async setLocal(description) {
    try {
      await this.pc.setLocalDescription({ type: description.type, sdp: mungeSdp(description.sdp, this.edits(false)) });
    } catch {
      await this.pc.setLocalDescription(description);
    }
  }

  async negotiate() {
    if (this.closed) return;
    try {
      this.makingOffer = true;
      const offer = await this.pc.createOffer();
      if (this.pc.signalingState !== 'stable') return;
      await this.setLocal(offer);
      this.send({ type: 'description', description: this.pc.localDescription.toJSON() });
    } catch (err) {
      console.warn('negotiate', err);
    } finally {
      this.makingOffer = false;
    }
  }

  renegotiate() {
    this.wantOffer = true;
    this.negotiate();
  }

  handle(data) {
    this.inbox = this.inbox
      .then(() => (data.type === 'description' ? this.onDescription(data.description) : this.onCandidate(data.candidate)))
      .catch((err) => console.warn('signal', err));
  }

  async onDescription(description) {
    if (this.closed || !description?.sdp) return;
    const pc = this.pc;
    const collision = description.type === 'offer' && (this.makingOffer || pc.signalingState !== 'stable');
    this.ignoreOffer = !this.polite && collision;
    if (this.ignoreOffer) return;
    if (collision && pc.signalingState !== 'stable') await pc.setLocalDescription({ type: 'rollback' });
    await pc.setRemoteDescription({ type: description.type, sdp: mungeSdp(description.sdp, this.edits(true)) });
    if (description.type === 'offer') {
      if (!this.tx) this.bind(pc.getTransceivers());
      this.applyCodecs();
      const answer = await pc.createAnswer();
      await this.setLocal(answer);
      this.send({ type: 'description', description: pc.localDescription.toJSON() });
      if (this.wantOffer) setTimeout(() => this.negotiate(), 0);
    } else {
      this.wantOffer = false;
    }
    if (this.live) await this.applyVideoParams();
  }

  async onCandidate(candidate) {
    if (this.closed || !candidate) return;
    try {
      await this.pc.addIceCandidate(candidate);
    } catch (err) {
      if (!this.ignoreOffer) console.warn('candidate', err);
    }
  }

  connectionChanged() {
    const state = this.pc.connectionState;
    this.onState?.(state);
    clearTimeout(this.restartTimer);
    if (state === 'failed') this.restart();
    else if (state === 'disconnected') {
      this.restartTimer = setTimeout(() => {
        if (this.pc.connectionState === 'disconnected') this.restart();
      }, 4000);
    }
  }

  restart() {
    if (!this.closed && this.initiator) this.pc.restartIce();
  }

  close() {
    this.closed = true;
    clearTimeout(this.restartTimer);
    this.pc.close();
  }
}
