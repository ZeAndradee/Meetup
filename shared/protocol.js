export const TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const MAX_MESSAGE_BYTES = 128 * 1024;
export const JOIN_TIMEOUT_MS = 10000;

const BACKLOG_MESSAGES = 1000;
const BACKLOG_BYTES = 1024 * 1024;
const RATE = { messages: 50, bytes: 256 * 1024 };
const BURST = { messages: 300, bytes: 1024 * 1024 };

export function sameToken(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export class Limiter {
  constructor() {
    this.messages = BURST.messages;
    this.bytes = BURST.bytes;
    this.at = Date.now();
  }

  allow(size) {
    const now = Date.now();
    const seconds = Math.max(0, now - this.at) / 1000;
    this.at = now;
    this.messages = Math.min(BURST.messages, this.messages + seconds * RATE.messages);
    this.bytes = Math.min(BURST.bytes, this.bytes + seconds * RATE.bytes);
    if (this.messages < 1 || this.bytes < size) return false;
    this.messages -= 1;
    this.bytes -= size;
    return true;
  }
}

export class Backlog {
  constructor() {
    this.items = [];
    this.bytes = 0;
  }

  push(text) {
    this.items.push(text);
    this.bytes += text.length;
    while (this.items.length > BACKLOG_MESSAGES || this.bytes > BACKLOG_BYTES) {
      this.bytes -= this.items.shift().length;
    }
  }

  drain() {
    const items = this.items;
    this.items = [];
    this.bytes = 0;
    return items;
  }
}
