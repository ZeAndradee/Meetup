export class Signal {
  constructor(url, handlers) {
    this.url = url;
    this.handlers = handlers;
    this.queue = [];
    this.isReady = false;
    this.closed = false;
    this.attempt = 0;
    this.timer = null;
    this.connect();
  }

  connect() {
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      this.attempt = 0;
      clearInterval(this.pinger);
      this.pinger = setInterval(() => this.sendNow({ t: 'ping' }), 25000);
      this.handlers.onOpen();
    };
    ws.onmessage = (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      this.handlers.onMessage(msg);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      clearInterval(this.pinger);
      this.isReady = false;
      if (this.closed) return;
      this.handlers.onDown();
      const delay = Math.min(8000, 400 * 2 ** this.attempt++);
      this.timer = setTimeout(() => this.connect(), delay);
    };
  }

  sendNow(msg) {
    if (this.ws?.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  send(msg) {
    if (this.isReady && this.sendNow(msg)) return;
    this.queue.push(msg);
    if (this.queue.length > 300) this.queue.shift();
  }

  ready(flush) {
    this.isReady = true;
    const pending = this.queue.splice(0);
    if (flush) for (const msg of pending) this.sendNow(msg);
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearInterval(this.pinger);
    this.ws?.close();
  }
}
