import { RnnoiseWorkletNode, loadRnnoise } from '../vendor/noise/index.js';

const vendor = new URL('../vendor/noise/', import.meta.url);
const asset = (name) => new URL(name, vendor).href;
const GATE_URL = new URL('./voice-gate.js', import.meta.url).href;

let wasm = null;
let ctx = null;
let modules = null;
let users = 0;

export function canProcess() {
  return typeof AudioWorkletNode === 'function';
}

export function canDenoise() {
  return canProcess() && typeof WebAssembly === 'object';
}

function acquire() {
  users++;
  if (!ctx) {
    ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    modules = new Map();
  }
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
  return ctx;
}

function release() {
  users--;
  if (users > 0 || !ctx) return;
  ctx.close().catch(() => {});
  ctx = null;
  modules = null;
}

function load(context, name, url) {
  if (!modules.has(name)) {
    const pending = context.audioWorklet.addModule(url);
    pending.catch(() => modules?.delete(name));
    modules.set(name, pending);
  }
  return modules.get(name);
}

async function createDenoiser(context) {
  wasm ||= loadRnnoise({ url: asset('rnnoise.wasm'), simdUrl: asset('rnnoise_simd.wasm') }).catch((err) => {
    wasm = null;
    throw err;
  });
  const [wasmBinary] = await Promise.all([wasm, load(context, 'rnnoise', asset('rnnoise-worklet.js'))]);
  const node = new RnnoiseWorkletNode(context, { maxChannels: 1, wasmBinary });
  node.channelCount = 1;
  node.channelCountMode = 'explicit';
  return node;
}

export async function createVoice(track, { denoise = false, gain = 1, auto = true, threshold = -50 } = {}) {
  const context = acquire();
  let source = null;
  let denoiser = null;
  let gate = null;
  try {
    await load(context, 'gate', GATE_URL);
    if (denoise) {
      try {
        denoiser = await createDenoiser(context);
      } catch (err) {
        console.warn('rnnoise', err);
      }
    }
    source = context.createMediaStreamSource(new MediaStream([track]));
    gate = new AudioWorkletNode(context, 'voice-gate', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: 'explicit',
      processorOptions: { gain, auto, threshold },
    });
    const sink = context.createMediaStreamDestination();
    sink.channelCount = 1;
    (denoiser ? source.connect(denoiser) : source).connect(gate).connect(sink);
    const output = sink.stream.getAudioTracks()[0];
    let echo = null;
    let stopped = false;
    return {
      track: output,
      denoised: !!denoiser,
      set(options) {
        gate.port.postMessage(options);
      },
      listen(callback) {
        gate.port.onmessage = callback ? ({ data }) => callback(data) : null;
        gate.port.postMessage({ report: !!callback });
      },
      echoTrack() {
        if (!echo) {
          echo = context.createMediaStreamDestination();
          gate.connect(echo);
        }
        return echo.stream.getAudioTracks()[0];
      },
      stopEcho() {
        if (!echo) return;
        gate.disconnect(echo);
        echo.stream.getAudioTracks().forEach((t) => t.stop());
        echo = null;
      },
      stop() {
        if (stopped) return;
        stopped = true;
        this.stopEcho();
        gate.port.onmessage = null;
        source.disconnect();
        denoiser?.disconnect();
        denoiser?.destroy();
        gate.disconnect();
        output.stop();
        release();
      },
    };
  } catch (err) {
    source?.disconnect();
    denoiser?.disconnect();
    denoiser?.destroy();
    gate?.disconnect();
    release();
    throw err;
  }
}
