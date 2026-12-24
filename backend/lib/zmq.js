// A minimal ZeroMQ SUB client, enough to read Bitcoin Core's notifications.
//
// Speaks ZMTP 3.0 with the NULL mechanism, which is all bitcoind's PUB sockets
// need. This avoids a native dependency in an otherwise pure JavaScript image.
// Spec: https://rfc.zeromq.org/spec/23/

const net = require('net');
const { EventEmitter } = require('events');

const GREETING_SIZE = 64;
const FLAG_MORE = 0x01;
const FLAG_LONG = 0x02;
const FLAG_COMMAND = 0x04;
const MAX_FRAME = 64 * 1024 * 1024;

function greeting() {
  const b = Buffer.alloc(GREETING_SIZE);
  b[0] = 0xff;
  b[9] = 0x7f;
  b[10] = 3; // version 3.0
  b.write('NULL', 12, 'ascii');
  return b;
}

// Only used for the short frames a subscriber sends.
function shortFrame(flags, body) {
  return Buffer.concat([Buffer.from([flags, body.length]), body]);
}

function readyCommand() {
  const value = Buffer.from('SUB');
  const size = Buffer.alloc(4);
  size.writeUInt32BE(value.length);
  return shortFrame(FLAG_COMMAND, Buffer.concat([
    Buffer.from('\x05READY', 'latin1'), Buffer.from('\x0bSocket-Type', 'latin1'), size, value
  ]));
}

/**
 * Emits 'ready' once subscribed, 'message' with an array of frame Buffers, and
 * 'close' (with an Error or undefined) exactly once. Does not reconnect.
 */
class ZmqSubscriber extends EventEmitter {
  constructor(endpoint, topic) {
    super();
    const match = /^tcp:\/\/\[?([^\]]+?)\]?:(\d+)$/.exec(endpoint);
    if (!match) throw new Error(`Unsupported ZMQ endpoint: ${endpoint}`);
    this.topic = topic;
    this.state = 'greeting';
    this.chunks = [];
    this.buffered = 0;
    this.needed = GREETING_SIZE;
    this.parts = [];
    this.closed = false;

    this.socket = net.connect({ host: match[1], port: Number(match[2]) });
    this.socket.setKeepAlive(true, 30000);
    this.socket.setNoDelay(true);
    this.socket.on('connect', () => this.socket.write(greeting()));
    this.socket.on('data', (chunk) => {
      this.chunks.push(chunk);
      this.buffered += chunk.length;
      if (this.buffered < this.needed) return;
      try {
        this.parse();
      } catch (e) {
        this.close(e);
      }
    });
    this.socket.on('error', (e) => this.close(e));
    this.socket.on('close', () => this.close());
  }

  close(error) {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.emit('close', error);
  }

  parse() {
    let buf = this.chunks.length === 1 ? this.chunks[0] : Buffer.concat(this.chunks);

    if (this.state === 'greeting') {
      if (buf[0] !== 0xff || buf[10] < 3) throw new Error('Peer does not speak ZMTP 3');
      buf = buf.subarray(GREETING_SIZE);
      this.socket.write(readyCommand());
      this.state = 'handshake';
    }

    this.needed = 2;
    while (!this.closed && buf.length >= 2) {
      const flags = buf[0];
      const headerSize = flags & FLAG_LONG ? 9 : 2;
      if (buf.length < headerSize) { this.needed = headerSize; break; }
      const size = flags & FLAG_LONG ? Number(buf.readBigUInt64BE(1)) : buf[1];
      if (size > MAX_FRAME) throw new Error(`ZMQ frame too large: ${size} bytes`);
      if (buf.length < headerSize + size) { this.needed = headerSize + size; break; }
      const body = buf.subarray(headerSize, headerSize + size);
      buf = buf.subarray(headerSize + size);
      this.onFrame(flags, body);
    }
    this.chunks = buf.length ? [buf] : [];
    this.buffered = buf.length;
  }

  onFrame(flags, body) {
    if (flags & FLAG_COMMAND) {
      if (this.state !== 'handshake') return;
      if (body.toString('latin1', 1, 1 + body[0]) !== 'READY') throw new Error('ZMQ handshake refused');
      this.state = 'open';
      // In ZMTP 3.0 a subscription is a message: 0x01 followed by the topic.
      this.socket.write(shortFrame(0, Buffer.concat([Buffer.from([1]), Buffer.from(this.topic)])));
      this.emit('ready');
      return;
    }
    this.parts.push(Buffer.from(body));
    if (flags & FLAG_MORE) return;
    const parts = this.parts;
    this.parts = [];
    this.emit('message', parts);
  }
}

module.exports = { ZmqSubscriber };
