const SILENCE = -100;
const AUTO_MARGIN = 15;
const AUTO_MIN = -65;
const AUTO_MAX = -20;

class VoiceGate extends AudioWorkletProcessor {
  constructor({ processorOptions = {} } = {}) {
    super();
    this.gain = processorOptions.gain ?? 1;
    this.auto = processorOptions.auto ?? true;
    this.manual = processorOptions.threshold ?? -50;
    this.floor = -60;
    this.env = 0;
    this.hold = 0;
    this.open = false;
    this.reporting = false;
    this.peak = SILENCE;
    this.since = 0;
    this.holdFrames = Math.round(sampleRate * 0.3);
    this.attack = 1 / (sampleRate * 0.004);
    this.release = 1 / (sampleRate * 0.08);
    this.reportFrames = Math.round(sampleRate / 30);
    this.port.onmessage = ({ data }) => {
      if ('gain' in data) this.gain = data.gain;
      if ('auto' in data) this.auto = data.auto;
      if ('threshold' in data) this.manual = data.threshold;
      if ('report' in data) {
        this.reporting = data.report;
        this.peak = SILENCE;
        this.since = 0;
      }
    };
  }

  threshold() {
    if (!this.auto) return this.manual;
    return Math.min(AUTO_MAX, Math.max(AUTO_MIN, this.floor + AUTO_MARGIN));
  }

  track(db, seconds, threshold) {
    if (db < this.floor) {
      this.floor += (db - this.floor) * Math.min(1, seconds / 0.15);
    } else {
      const rate = db < threshold ? 6 : 1;
      this.floor = Math.min(db, this.floor + rate * seconds);
    }
    this.floor = Math.max(SILENCE, Math.min(-10, this.floor));
  }

  process(inputs, outputs) {
    const input = inputs[0]?.[0];
    const out = outputs[0];
    const frames = out[0].length;
    if (!input) {
      for (const channel of out) channel.fill(0);
      return true;
    }
    const gain = this.gain;
    let sum = 0;
    for (let i = 0; i < frames; i++) {
      const v = input[i] * gain;
      sum += v * v;
    }
    const db = Math.max(SILENCE, 10 * Math.log10(sum / frames + 1e-12));
    const threshold = this.threshold();
    this.track(db, frames / sampleRate, threshold);
    if (db >= threshold) {
      this.open = true;
      this.hold = this.holdFrames;
    } else if (this.hold > 0) {
      this.hold -= frames;
    } else {
      this.open = false;
    }
    const target = this.open ? 1 : 0;
    const channel = out[0];
    let env = this.env;
    for (let i = 0; i < frames; i++) {
      if (env < target) env = Math.min(target, env + this.attack);
      else if (env > target) env = Math.max(target, env - this.release);
      channel[i] = input[i] * gain * env;
    }
    this.env = env;
    for (let c = 1; c < out.length; c++) out[c].set(channel);
    if (this.reporting) {
      if (db > this.peak) this.peak = db;
      this.since += frames;
      if (this.since >= this.reportFrames) {
        this.port.postMessage({ level: this.peak, threshold, open: this.open });
        this.peak = SILENCE;
        this.since = 0;
      }
    }
    return true;
  }
}

registerProcessor('voice-gate', VoiceGate);
