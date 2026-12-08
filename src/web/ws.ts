import { createHash } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME_BYTES = 2 * 1024 * 1024;

export interface WsConnection {
  send(message: unknown): void;
  close(code?: number, reason?: string): void;
  onMessage(handler: (text: string) => void): void;
  onClose(handler: () => void): void;
}

/** 自研的最小 WebSocket 服务器：只处理文本帧、close、ping/pong。 */
export function attachWebSocket(
  server: Server,
  pathname: string,
  onConnection: (connection: WsConnection) => void,
): void {
  server.on("upgrade", (request: IncomingMessage, socket: Duplex) => {
    let url: URL;
    try {
      url = new URL(request.url ?? "/", "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname !== pathname) {
      socket.destroy();
      return;
    }

    const key = request.headers["sec-websocket-key"];
    const upgrade = request.headers.upgrade;
    if (typeof key !== "string" || upgrade?.toLowerCase() !== "websocket") {
      socket.destroy();
      return;
    }

    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      [
        "HTTP/1.1 101 Switching Protocols",
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Accept: ${accept}`,
        "",
        "",
      ].join("\r\n"),
    );

    onConnection(new WsConnectionImpl(socket));
  });
}

class WsConnectionImpl implements WsConnection {
  private buffer = Buffer.alloc(0);
  private messageHandlers: Array<(text: string) => void> = [];
  private closeHandlers: Array<() => void> = [];
  private closed = false;

  constructor(private readonly socket: Duplex) {
    socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.processFrames();
    });
    socket.on("close", () => this.finish());
    socket.on("end", () => this.finish());
    socket.on("error", () => this.finish());
  }

  send(message: unknown): void {
    if (this.closed) return;
    const payload = Buffer.from(JSON.stringify(message), "utf8");
    this.socket.write(this.frame(0x1, payload));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2, "utf8");
    this.socket.write(this.frame(0x8, payload));
    this.socket.end();
    this.finish();
  }

  onMessage(handler: (text: string) => void): void {
    this.messageHandlers.push(handler);
  }

  onClose(handler: () => void): void {
    this.closeHandlers.push(handler);
  }

  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.closeHandlers) handler();
  }

  private emitText(text: string): void {
    for (const handler of this.messageHandlers) handler(text);
  }

  private processFrames(): void {
    while (this.buffer.length >= 2) {
      const first = this.buffer[0];
      const second = this.buffer[1];
      const fin = (first & 0x80) !== 0;
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let length = second & 0x7f;
      let offset = 2;

      if (length === 126) {
        if (this.buffer.length < 4) return;
        length = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (this.buffer.length < 10) return;
        const big = this.buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME_BYTES)) {
          this.close(1009, "frame too large");
          return;
        }
        length = Number(big);
        offset = 10;
      }

      if (!masked) {
        this.close(1002, "client frames must be masked");
        return;
      }
      if (this.buffer.length < offset + 4 + length) return;

      const mask = this.buffer.subarray(offset, offset + 4);
      const data = this.buffer.subarray(offset + 4, offset + 4 + length);
      const payload = Buffer.alloc(length);
      for (let index = 0; index < length; index++) {
        payload[index] = data[index] ^ mask[index % 4];
      }
      this.buffer = this.buffer.subarray(offset + 4 + length);

      if (!fin) {
        this.close(1003, "fragmented frames are not supported");
        return;
      }
      this.handleFrame(opcode, payload);
    }
  }

  private handleFrame(opcode: number, payload: Buffer): void {
    switch (opcode) {
      case 0x1:
        this.emitText(payload.toString("utf8"));
        break;
      case 0x8:
        this.close(1000, "");
        break;
      case 0x9:
        this.socket.write(this.frame(0xa, payload));
        break;
      case 0xa:
        break;
      default:
        this.close(1003, "unsupported opcode");
        break;
    }
  }

  private frame(opcode: number, payload: Buffer): Buffer {
    const length = payload.length;
    let header: Buffer;
    if (length < 126) {
      header = Buffer.alloc(2);
      header[1] = length;
    } else if (length < 65536) {
      header = Buffer.alloc(4);
      header[1] = 126;
      header.writeUInt16BE(length, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(length), 2);
    }
    header[0] = 0x80 | opcode;
    return Buffer.concat([header, payload]);
  }
}
