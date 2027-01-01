import { afterEach, describe, expect, it } from "bun:test";
import { createServer, type Socket } from "node:net";
import { cut, LineKeeper, matches, Outbox, parseKeepLines } from "../src/lines";
import type { SocketFactory } from "../src";

const b64 = (bytes: number[]) => ({ b64: Buffer.from(bytes).toString("base64url") });
const real: SocketFactory = (url) => new WebSocket(url) as never;
const fast = { connectMs: 200, heartbeatMs: 60, retryMs: [20, 60] as [number, number], refusedRetryMs: [500, 500] as [number, number] };
const until = async (what: string, done: () => boolean, ms = 4000) => {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
};

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function keeping() {
  const frames: any[] = [];
  const keeper = new LineKeeper(real, (method, params) => frames.push(structuredClone({ method, params })), undefined, fast);
  cleanups.push(() => keeper.stop());
  const events = () => frames.filter((frame) => frame.method === "line.heard").flatMap((frame) => frame.params.events);
  const beats = () => frames.filter((frame) => frame.method === "node.heartbeat").flatMap((frame) => frame.params.ha);
  return { keeper, frames, events, beats, keep: (recipe: any, term = 4) => keeper.keep(parseKeepLines({ term, lines: [{ id: "l", recipe }] })!) };
}

/** A broker: `say` is run for each connection with what it reads. */
async function broker(say: (socket: Socket, heard: () => Buffer) => void) {
  const sockets: Socket[] = [];
  const server = createServer((socket) => {
    let heard = Buffer.alloc(0);
    sockets.push(socket);
    socket.on("data", (chunk) => { heard = Buffer.concat([heard, chunk]); });
    socket.on("error", () => {});
    say(socket, () => heard);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return { sockets, port: (server.address() as { port: number }).port };
}
const mqtt = (port: number, more: object = {}) => ({
  transport: { kind: "tcp", host: "127.0.0.1", port, tls: false, framing: "mqtt" },
  opening: [{ send: b64([0x10, 1, 9]) }, { await: { bytes: [[0, 0x20], [3, 0]] }, send: b64([0x82, 1, 7]) }],
  ignore: [{ bytes: [[0, 0xd0]] }],
  gatherMs: 5,
  ...more,
});

describe("the parts of a recipe", () => {
  it("cuts whole packets out of what was read", () => {
    const bytes = new Uint8Array([0xd0, 0, 0x30, 0x81, 0x01, ...Array(130).fill(7)]);
    expect(cut(bytes.slice(0, 1), "mqtt").frames).toEqual([]);
    expect(cut(bytes.slice(0, 50), "mqtt").frames).toEqual([new Uint8Array([0xd0, 0])]);
    const read = cut(bytes, "mqtt");
    expect(read.frames.map((frame) => frame.length)).toEqual([2, 132]);
    expect(read.rest).toEqual(new Uint8Array([7]));
    expect(() => cut(new Uint8Array([0x30, 0xff, 0xff, 0xff, 0xff]), "mqtt")).toThrow("not MQTT");
    expect(() => cut(new Uint8Array([0x30, 0xff, 0xff, 0xff, 0x7f]), "mqtt")).toThrow("too large");
    expect(cut(new Uint8Array([1, 2]), "raw").frames).toEqual([new Uint8Array([1, 2])]);
  });

  it("matches text and bytes", () => {
    expect(matches({ includes: '"auth_ok"' }, '{"type":"auth_ok"}')).toBe(true);
    expect(matches({ includes: "auth_ok" }, "auth_invalid")).toBe(false);
    expect(matches({ bytes: [[0, 32], [3, 0]] }, new Uint8Array([32, 3, 0, 0]))).toBe(true);
    expect(matches({ bytes: [[0, 32], [3, 0]] }, new Uint8Array([32, 3, 0]))).toBe(false);
  });

  it("refuses an assignment it could not follow", () => {
    expect(parseKeepLines({ term: 1, lines: [] })).toEqual({ term: 1, lines: [] });
    for (const transport of [{ kind: "udp" }, { kind: "websocket", urls: [] }, { kind: "tcp", host: "h", port: 1, tls: true, framing: "x" }])
      expect(parseKeepLines({ term: 1, lines: [{ id: "a", recipe: { transport, opening: [] } }] })).toBeNull();
  });

  it("keeps the newest when too much waits, and says how many went", async () => {
    const sent: any[] = [];
    const outbox = new Outbox(1, "l", 10, (method, params) => sent.push({ method, params }));
    cleanups.push(() => outbox.stop());
    outbox.push({ type: "open", at: 0 });
    outbox.push({ type: "open", at: 1 });
    for (let at = 2; at < 207; at++) outbox.push({ type: "frame", at });
    await until("the rest", () => sent.length === 2);
    expect(sent[1].params.dropped).toBe(6);
    expect(sent[1].params.events).toHaveLength(200);
    expect(sent[1].params.events.slice(0, 2)).toEqual([{ type: "open", at: 1 }, { type: "frame", at: 8 }]);
  });
});

describe("keeping a line", () => {
  it("follows a recipe over TCP and hands on what it hears", async () => {
    const service = await broker(async (socket, heard) => {
      await until("the first words", () => heard().length === 3);
      // The answer in two pieces, the first push in the same breath as its end.
      socket.write(Buffer.from([0x20, 3, 0]));
      await new Promise((resolve) => setTimeout(resolve, 20));
      socket.write(Buffer.from([0, 0, 0x30, 1, 5, 0xd0, 0]));
      await until("the subscription", () => heard().length === 6);
      expect([...heard()]).toEqual([0x10, 1, 9, 0x82, 1, 7]);
    });
    const run = keeping();
    run.keep(mqtt(service.port));
    await until("what was pushed", () => run.events().length === 2);
    // The answer to a keep-alive is not handed on.
    expect(run.events()).toMatchObject([{ type: "open" }, { type: "frame", frame: { b64: "MAEF" } }]);
    await until("a beat", () => run.beats().some((beat) => beat.connected));
    expect(run.beats().at(-1)).toEqual({ term: 4, connection: "l", connected: true, error: null });
    service.sockets[0]!.end();
    await until("another connection", () => service.sockets.length === 2);
    expect(run.events()[2]).toMatchObject({ type: "closed", reason: "the connection ended" });
  });

  it("says what it heard when it is refused, and does not hurry to ask again", async () => {
    const service = await broker((socket) => void socket.write(Buffer.from([0x20, 3, 0, 0x87, 0])));
    const run = keeping();
    run.keep(mqtt(service.port));
    await until("the refusal", () => run.events().length === 1);
    expect(run.events()[0]).toMatchObject({ type: "refused", step: 1, frame: { b64: "IAMAhwA" } });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(service.sockets).toHaveLength(1);
    expect(run.beats().at(-1)).toMatchObject({ connected: false });
  });

  it("connects again when nothing was heard for too long, and not after it was stopped", async () => {
    const service = await broker((socket) => void socket.write(Buffer.from([0x20, 3, 0, 0, 0])));
    const run = keeping();
    run.keep(mqtt(service.port, { silentMs: 40 }));
    await until("a second connection", () => service.sockets.length >= 2);
    expect(run.events().find((event) => event.type === "closed").reason).toBe("nothing heard for too long");
    run.keeper.stop();
    const [connections, frames] = [service.sockets.length, run.frames.length];
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect([service.sockets.length, run.frames.length]).toEqual([connections, frames]);
  });

  it("numbers what it sends, passes over an address that does not answer, and says nothing of it", async () => {
    const received: string[] = [];
    const home = Bun.serve({
      port: 0, hostname: "127.0.0.1",
      fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("", { status: 404 })),
      websocket: { open(ws) { ws.send("hi"); }, message(ws, raw) { received.push(String(raw)); ws.send("news"); } },
    });
    const dead = await broker(() => {});
    cleanups.push(() => home.stop(true));
    const run = keeping();
    run.keep({
      transport: { kind: "websocket", urls: [`ws://127.0.0.1:${dead.port}`, `ws://127.0.0.1:${home.port}`] },
      opening: [{ await: { includes: "hi" }, send: '{"id":$seq}' }],
      keepAlive: { everyMs: 1000, send: '{"id":$seq,"type":"ping"}' },
      gatherMs: 5,
    });
    await until("a keep-alive", () => received.length === 2);
    expect(received).toEqual(['{"id":1}', '{"id":2,"type":"ping"}']);
    expect(run.events().slice(0, 2)).toMatchObject([{ type: "open" }, { type: "frame", frame: "news" }]);
  });
});
