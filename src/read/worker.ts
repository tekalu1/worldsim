// 人のファイルを部品で解く側のスレッド。資料は信頼しない物なので、外への通信の口を先に外す。
import net from "node:net";
import { parentPort } from "node:worker_threads";
import { pictureOf, readBytes } from "./kinds.ts";
import { UnreadError } from "./part.ts";

const shut = () => {
  throw new Error("資料を読む間は、外へつながない");
};
Object.assign(globalThis, { fetch: shut, WebSocket: shut, EventSource: shut });
net.Socket.prototype.connect = shut;

parentPort!.on("message", async ({ ext, bytes, ref }: { ext: string; bytes: Uint8Array; ref?: string }) => {
  try {
    const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    parentPort!.postMessage({ value: await (ref === undefined ? readBytes(ext, b) : pictureOf(ext, b, ref)) });
  } catch (e) {
    parentPort!.postMessage(e instanceof UnreadError ? { unread: { code: e.code, message: e.message } } : { broken: true });
  }
});
