const CHIMES = {
  join: [523.25, 783.99],
  leave: [659.25, 440],
  mute: [392],
  unmute: [587.33],
  live: [523.25, 659.25, 783.99],
};

export class Mixer {
  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.buses = { voice: this.ctx.createGain(), stream: this.ctx.createGain() };
    for (const bus of Object.values(this.buses)) bus.connect(this.ctx.destination);
    this.nodes = new Map();
    this.buffer = new Float32Array(512);
  }

  resume() {
    if (this.ctx.state !== 'running') this.ctx.resume().catch(() => {});
  }

  add(key, track, { volume = 1, output = true, bus = 'voice' } = {}) {
    this.remove(key);
    if (!track) return;
    const stream = new MediaStream([track]);
    let element = null;
    if (output) {
      element = new Audio();
      element.muted = true;
      element.srcObject = stream;
      element.play().catch(() => {});
    }
    const source = this.ctx.createMediaStreamSource(stream);
    const analyser = this.ctx.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0;
    source.connect(analyser);
    let gain = null;
    if (output) {
      gain = this.ctx.createGain();
      gain.gain.value = volume;
      source.connect(gain);
      gain.connect(this.buses[bus] || this.buses.voice);
    }
    this.nodes.set(key, { element, source, analyser, gain });
  }

  setVolume(key, volume) {
    const node = this.nodes.get(key);
    if (node?.gain) node.gain.gain.setTargetAtTime(volume, this.ctx.currentTime, 0.02);
  }

  level(key) {
    const node = this.nodes.get(key);
    if (!node) return 0;
    node.analyser.getFloatTimeDomainData(this.buffer);
    let sum = 0;
    for (let i = 0; i < this.buffer.length; i++) sum += this.buffer[i] * this.buffer[i];
    return Math.sqrt(sum / this.buffer.length);
  }

  remove(key) {
    const node = this.nodes.get(key);
    if (!node) return;
    node.source.disconnect();
    node.gain?.disconnect();
    if (node.element) node.element.srcObject = null;
    this.nodes.delete(key);
  }

  setDeafened(deafened) {
    this.buses.voice.gain.setTargetAtTime(deafened ? 0 : 1, this.ctx.currentTime, 0.01);
  }

  async setSink(deviceId) {
    if (typeof this.ctx.setSinkId !== 'function') return;
    try {
      await this.ctx.setSinkId(deviceId || '');
    } catch (err) {
      console.warn('speaker', err);
    }
  }

  chime(kind) {
    const notes = CHIMES[kind];
    if (!notes || this.ctx.state !== 'running') return;
    const start = this.ctx.currentTime + 0.01;
    notes.forEach((frequency, i) => {
      const osc = this.ctx.createOscillator();
      const env = this.ctx.createGain();
      const t = start + i * 0.085;
      osc.type = 'sine';
      osc.frequency.value = frequency;
      env.gain.setValueAtTime(0, t);
      env.gain.linearRampToValueAtTime(0.06, t + 0.012);
      env.gain.exponentialRampToValueAtTime(0.0001, t + 0.24);
      osc.connect(env).connect(this.ctx.destination);
      osc.start(t);
      osc.stop(t + 0.26);
    });
  }

  close() {
    for (const key of [...this.nodes.keys()]) this.remove(key);
    this.ctx.close().catch(() => {});
  }
}
