const STEP_HEIGHTS = [1440, 1080, 720, 540];
const LOW_FPS = 30;
const BUSY = 0.8;
const STRAIN_CYCLES = 3;
const CALM_CYCLES = 10;
const MAX_CALM_CYCLES = 160;
const BOUNCE_MS = 30000;
const VIEWER_BAD_CYCLES = 3;
const VIEWER_GOOD_CYCLES = 30;
const MAX_VIEWER_GOOD_CYCLES = 300;
const DROP_RATIO = 0.1;

export function isWeakDevice() {
  const cores = navigator.hardwareConcurrency || 8;
  const memory = navigator.deviceMemory || 8;
  return cores <= 4 || memory < 8;
}

function nextStep({ height, fps }, priority) {
  const lower = STEP_HEIGHTS.find((h) => h < height);
  if (fps > LOW_FPS && (priority === 'framerate' || height <= 720 || !lower)) return { height, fps: LOW_FPS };
  return lower ? { height: lower, fps } : null;
}

export function loadSteps(quality, height) {
  const steps = [{ height: height || 1080, fps: quality.fps }];
  for (let next = nextStep(steps[0], quality.priority); next; next = nextStep(next, quality.priority)) steps.push(next);
  return steps;
}

export function lightStep(steps) {
  const index = steps.findIndex((s) => s.height <= 720 && s.fps <= LOW_FPS);
  return index < 0 ? steps.length - 1 : index;
}

export function stepConstraints({ height, fps }) {
  return {
    frameRate: { ideal: fps, max: fps },
    width: { max: Math.ceil((height * 16) / 9) },
    height: { max: height },
  };
}

export function stepLabel({ height, fps }) {
  return `${height}p${fps}`;
}

export class StreamGuard {
  constructor(steps, step) {
    this.steps = steps;
    this.step = step;
    this.strain = 0;
    this.calm = 0;
    this.calmNeeded = CALM_CYCLES;
    this.raisedAt = -Infinity;
  }

  strained(samples) {
    const frameMs = 1000 / this.steps[this.step].fps;
    return samples.some((s) => s.limit === 'cpu' || (s.encodeMs != null && s.encodeMs > frameMs * BUSY));
  }

  update(samples, now) {
    if (!samples.length) return null;
    if (this.strained(samples)) {
      this.calm = 0;
      if (++this.strain < STRAIN_CYCLES || this.step >= this.steps.length - 1) return null;
      this.strain = 0;
      if (now - this.raisedAt < BOUNCE_MS) this.calmNeeded = Math.min(this.calmNeeded * 2, MAX_CALM_CYCLES);
      return ++this.step;
    }
    this.strain = 0;
    if (this.step === 0 || ++this.calm < this.calmNeeded) return null;
    this.calm = 0;
    this.raisedAt = now;
    return --this.step;
  }
}

export class ViewerGuard {
  constructor() {
    this.low = false;
    this.bad = 0;
    this.good = 0;
    this.goodNeeded = VIEWER_GOOD_CYCLES;
  }

  struggling(d) {
    const frameMs = d.fps > 0 ? 1000 / d.fps : null;
    if (d.dropRatio != null && d.dropRatio > DROP_RATIO) return true;
    if (frameMs && d.decodeMs != null && d.decodeMs > frameMs * BUSY) return true;
    return d.hardware === false && d.newFreezes > 0;
  }

  update(d) {
    if (!d || d.decodeMs == null) return null;
    if (this.struggling(d)) {
      this.good = 0;
      if (this.low || ++this.bad < VIEWER_BAD_CYCLES) return null;
      this.bad = 0;
      this.low = true;
      return 'low';
    }
    this.bad = 0;
    if (!this.low || ++this.good < this.goodNeeded) return null;
    this.good = 0;
    this.low = false;
    this.goodNeeded = Math.min(this.goodNeeded * 2, MAX_VIEWER_GOOD_CYCLES);
    return 'normal';
  }
}
