# Meetup

Peer-to-peer voice rooms with smooth, high bitrate screen sharing for games. Audio and video go straight between browsers; the small Node server only introduces people to each other.

## Run it

```bash
npm install
npm start
```

Open http://localhost:3000, enter your name and create a room.

## Invite friends

Browsers only allow the microphone and screen capture on HTTPS (or localhost), so friends need an HTTPS link.

Quickest option, using Cloudflare's free quick tunnel:

```bash
npm start
npm run tunnel
```

The tunnel prints an `https://….trycloudflare.com` address. Open that address yourself, create a room, then use **Copy invite link**. The copied link always points at whatever address you opened the app from.

For a permanent link, deploy the folder to any host that runs Node and serves HTTPS (Render, Fly.io, Railway, a VPS behind Caddy or nginx), or to Cloudflare Workers as below.

## Deploy to Cloudflare

Cloudflare can't run `server.js`, so `worker/index.js` does the same job there: it serves `public/`, answers `/config`, and runs each room's signaling in a Durable Object. Deploying only the static files gives 404s on room links and leaves everyone stuck on "Reconnecting…".

```bash
npm run deploy
```

This needs Node 22 or later and a Cloudflare login (`npx wrangler login`). `wrangler.jsonc` names the Worker `meetup` and attaches `meetup.trackr.fm`; change both to match your account. If the repository is connected to Cloudflare Workers Builds, pushing is enough. Durable Objects work on the free plan.

Set `TURN_URL`, `TURN_USERNAME`, `TURN_CREDENTIAL` and `MAX_PEERS` under the Worker's **Settings → Variables and Secrets**.

## Using it

- **Share screen** goes live. Friends see a tile and click **Watch stream**. You only encode and upload for people who are actually watching.
- The arrow next to the share button sets resolution, frame rate and whether to include audio. Its **Advanced** tab holds bitrate, codec and what to sacrifice when bandwidth runs short. Changes apply while you are live.
- **Window audio only** (on by default): when you share a window, only that app's sound goes out, so friends hear the game but not your notifications, music or their own voices coming back. Turn it off to send your whole computer's sound with a window. It needs Chrome or Edge 141 or later; other browsers fall back to their usual audio options.
- Click or right-click a friend to change their volume (0–600%) or mute them just for you. Settings are remembered per name.
- Click a stream to focus it. Everyone else, and any other streams, move to a strip underneath. Hover the focused stream and use the arrow above that strip to hide or show it.
- Hover a stream for its volume (0–600%) and full screen. Double-click a focused stream for full screen.
- Right-click a stream for its volume, mute, stream info (resolution, fps, bitrate, codec, loss), focus, full screen and stop watching (or stop sharing, on your own stream).
- **Settings → Voice & audio** holds input and output devices, input and output volume (0–200%), a mic test that plays you back the way others hear you, and **input sensitivity**: automatic by default, or turn it off and drag the marker over the live meter so only sound louder than it is sent.
- **Noise suppression** in Settings defaults to **Advanced**: your mic runs through [RNNoise](https://github.com/xiph/rnnoise), a small neural network that removes keyboard clicks, fans and background chatter before your voice leaves the browser. **Standard** uses the browser's built-in filter, which only handles steady noise. If a browser can't run RNNoise, it falls back to Standard.
- `M` mutes, `D` deafens (silences voices but keeps stream audio), `F` toggles full screen on the focused stream, `Esc` goes back to the grid.

## Why the stream stays smooth

- **Never drops resolution or fps by default.** The encoder uses `maintain-framerate-and-resolution`, so under pressure it compresses harder instead of falling to 720p or 30 fps. You can switch to sacrificing resolution or frame rate in the quality menu.
- **Motion content hint.** The capture track is marked as `motion`, so Chrome encodes it like video rather than slides, and doesn't throttle the frame rate the way regular screen sharing does.
- **Hardware encoding first.** Auto picks the first codec your GPU encodes (AV1, then H.265, then H.264, then VP9) using Media Capabilities, so the game keeps its CPU. The quality menu marks which codecs are hardware on your machine. If a friend can't decode your codec, that connection falls back to H.264 on its own.
- **No slow bitrate ramp.** The connection starts at up to 6 Mb/s with a bandwidth floor of a quarter of your target, and the encoder is allowed up to the target (9 Mb/s for 1080p60 by default, up to 40 Mb/s).
- **Game audio in stereo.** Shared audio goes out as 160 kb/s stereo Opus with echo cancellation, noise suppression and gain control off. Voice uses 64 kb/s Opus.

## Tips for game streaming

- Use Chrome or Edge.
- Run games in borderless windowed mode. Exclusive fullscreen can capture as black.
- To include game sound, pick the game in the **Window** tab and turn on **Share window audio** in the picker. Only the game is heard. Sharing your **entire screen** with **Share system audio** also works, but sends every sound on your computer.
- Right-click your own stream and turn on **Stream info**: it shows capture fps, encoder (GPU or CPU) and each viewer's fps, bitrate and whether something is limiting it (CPU or bandwidth).

## Limits

- Each viewer is a separate upload. At 9 Mb/s, three viewers need about 27 Mb/s of upload, so lower the bitrate if your upload is smaller.
- Each viewer is also a separate hardware encoder session. Consumer GPUs allow several at once, which covers a group of friends.
- Without a TURN server, a few strict networks can't connect directly; the friend's tile will say "Can't connect". Add one with the variables below.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port |
| `HOST` | `0.0.0.0` | Interface to bind |
| `MAX_PEERS` | `12` | People per room |
| `TURN_URL` | none | TURN server URL(s), comma separated, e.g. `turn:turn.example.com:3478` |
| `TURN_USERNAME` | none | TURN username |
| `TURN_CREDENTIAL` | none | TURN password |

## Vendored files

`public/vendor/noise` holds the RNNoise worklet and WebAssembly files from [`@sapphi-red/web-noise-suppressor`](https://github.com/sapphi-red/web-noise-suppressor) (MIT), copied so the app runs without a bundler. After upgrading that package, run `npm run vendor` to refresh them.
