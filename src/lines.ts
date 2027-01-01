/**
 * Lines the platform has this bot keep: connections to somebody else's service, such as a Mijia
 * account's push broker or the shop's Home Assistant.
 *
 * This follows a recipe and knows no protocol. The recipe says where to connect, what to say first and
 * which answers to wait for, what keeps the connection alive and which frames nobody needs. Everything
 * else heard is sent to the platform as it came (`line.heard`), which reads it. So a change in what is
 * subscribed to, or how it is understood, is no change here. PRiSM Launcher and HINATA IO do the same
 * in Rust (`clients/prism-launcher/src/lines.rs` in PRiSM); keep the behaviour alike.
 */
import { connect as connectTcp, type Socket } from "node:net";
import { connect as connectTls } from "node:tls";
import type { SocketFactory, SocketLike } from "./index.js";

type Json = Record<string, unknown>;
type Frame = string | Uint8Array;
type WireFrame = string | { b64: string };
/** A frame matches when it has all of what is named; `bytes` are `[offset, value]`. */
type Matcher = { includes?: string; bytes?: Array<[number, number]> };
type Transport =
  /** Tried in order, starting from the one that worked last; the shop-local address comes first. */
  | { kind: "websocket"; urls: string[] }
  | { kind: "tcp"; host: string; port: number; tls: boolean; framing: "mqtt" | "raw" };
type Recipe = {
  transport: Transport;
  opening: Array<{ await?: Matcher; send?: WireFrame }>;
  openingTimeoutMs?: number;
  keepAlive?: { everyMs: number; send: WireFrame };
  silentMs?: number;
  ignore?: Matcher[];
  gatherMs?: number;
};
/** All the lines to keep; whatever was kept before is over. `term` names the assignment in everything said about it. */
export type KeepLines = { term: number; lines: Array<{ id: string; recipe: Recipe }> };

export type LineTiming = {
  /** How long one address gets to answer before the next is tried. */
  connectMs: number;
  /** How often the health of every line is said, which also renews the assignment. */
  heartbeatMs: number;
  /** The first wait and the longest, after a connection ended or could not be made. */
  retryMs: [number, number];
  /** The same after the opening was refused: the same words will most likely be refused again. */
  refusedRetryMs: [number, number];
};
export const LINE_TIMING: LineTiming = {
  connectMs: 10_000,
  heartbeatMs: 60_000,
  retryMs: [2_000, 300_000],
  refusedRetryMs: [30_000, 900_000],
};

const OPENING_TIMEOUT_MS = 20_000;
/** Events kept while they wait to be sent. Past this the oldest frames go, and the platform is told how many. */
const KEPT_EVENTS = 200;
/** No MQTT packet a subscriber gets is near this; one that claims to be is not MQTT. */
const MAX_PACKET = 1024 * 1024;
const SEQUENCE = "$seq";

const isRecord = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const reasonOf = (error: unknown) => (error instanceof Error && error.message ? error.message : typeof error === "string" ? error : "connection error");
const fromWire = (frame: WireFrame): Frame => (typeof frame === "string" ? frame : new Uint8Array(Buffer.from(frame.b64, "base64url")));
const toWire = (frame: Frame): WireFrame => (typeof frame === "string" ? frame : { b64: Buffer.from(frame).toString("base64url") });

const isFrame = (value: unknown) => typeof value === "string" || (isRecord(value) && typeof value.b64 === "string");
const isMatcher = (value: unknown) => isRecord(value) && (value.includes === undefined || typeof value.includes === "string")
  && (value.bytes === undefined || (Array.isArray(value.bytes) && value.bytes.every((pair) => Array.isArray(pair) && typeof pair[0] === "number" && typeof pair[1] === "number")));
const isNumber = (value: unknown) => value === undefined || (typeof value === "number" && Number.isFinite(value));

function isRecipe(value: unknown): value is Recipe {
  if (!isRecord(value) || !isRecord(value.transport) || !Array.isArray(value.opening)) return false;
  const { transport, opening, keepAlive, ignore } = value;
  const reachable = transport.kind === "websocket"
    ? Array.isArray(transport.urls) && transport.urls.length > 0 && transport.urls.every((url) => typeof url === "string")
    : transport.kind === "tcp" && typeof transport.host === "string" && typeof transport.port === "number"
      && typeof transport.tls === "boolean" && (transport.framing === "mqtt" || transport.framing === "raw");
  return reachable
    && opening.every((step) => isRecord(step) && (step.await === undefined || isMatcher(step.await)) && (step.send === undefined || isFrame(step.send)))
    && (keepAlive === undefined || (isRecord(keepAlive) && typeof keepAlive.everyMs === "number" && isFrame(keepAlive.send)))
    && (ignore === undefined || (Array.isArray(ignore) && ignore.every(isMatcher)))
    && isNumber(value.openingTimeoutMs) && isNumber(value.silentMs) && isNumber(value.gatherMs);
}

/** An assignment, or null when it is not one this bot can follow: then there is nothing for it to keep. */
export function parseKeepLines(value: unknown): KeepLines | null {
  if (!isRecord(value) || typeof value.term !== "number" || !Array.isArray(value.lines)) return null;
  return value.lines.every((line) => isRecord(line) && typeof line.id === "string" && isRecipe(line.recipe)) ? (value as KeepLines) : null;
}

export function matches(matcher: Matcher, frame: Frame): boolean {
  if (matcher.includes !== undefined && !(typeof frame === "string" ? frame : Buffer.from(frame).toString("utf8")).includes(matcher.includes)) return false;
  return (matcher.bytes ?? []).every(([at, value]) => (typeof frame === "string" ? frame.charCodeAt(at) : frame[at]) === value);
}

/** Cut whole frames off the front of what was read: MQTT packets, or for `raw` all there is. */
export function cut(buffer: Uint8Array, framing: "mqtt" | "raw"): { frames: Uint8Array[]; rest: Uint8Array } {
  if (framing === "raw") return { frames: buffer.length ? [buffer] : [], rest: new Uint8Array() };
  const frames: Uint8Array[] = [];
  let start = 0;
  next: while (true) {
    let length = 0;
    for (let index = 0; index < 4; index++) {
      const byte = buffer[start + 1 + index];
      if (byte === undefined) break next;
      length += (byte & 127) * 128 ** index;
      if (byte & 128) continue;
      const size = 2 + index + length;
      if (size > MAX_PACKET) throw new Error("a packet is too large");
      if (buffer.length < start + size) break next;
      frames.push(buffer.slice(start, start + size));
      start += size;
      continue next;
    }
    throw new Error("this is not MQTT");
  }
  return { frames, rest: buffer.slice(start) };
}

/** One connection: what it hears waits here until asked for. */
class Connection {
  private readonly heard: Frame[] = [];
  private ended: string | null = null;
  private wake: (() => void) | null = null;
  send: (frame: Frame) => void = () => {};
  close: () => void = () => {};

  hear(frame: Frame): void {
    if (this.ended !== null) return;
    this.heard.push(frame);
    this.wake?.();
  }

  end(reason: string): void {
    if (this.ended !== null) return;
    this.ended = reason;
    this.wake?.();
  }

  /** The next frame; null when none came within `ms`. Throws once the connection has ended and all it said was taken. */
  async next(ms: number): Promise<Frame | null> {
    if (!this.heard.length && this.ended === null && ms > 0) {
      await new Promise<void>((resolve) => {
        // A longer wait than a timer can hold is no different from a long one: it is asked again.
        const timer = setTimeout(resolve, Math.min(ms, 0x7fffffff));
        this.wake = () => { clearTimeout(timer); resolve(); };
      });
      this.wake = null;
    }
    const frame = this.heard.shift();
    if (frame !== undefined) return frame;
    if (this.ended !== null) throw new Error(this.ended);
    return null;
  }
}

/** Why a line is down. `slow`: it was refused, so there is no hurry to ask again. */
class Failure extends Error {
  constructor(message: string, readonly slow: boolean, readonly step = 0, readonly frame?: Frame) { super(message); }
}

type Health = { line: string; connected: boolean; error: string | null };
type Logger = { warn(...args: unknown[]): void };
type Sender = (frame: Json) => void;

/** What was heard on one line and not sent yet. Sent together, at least `gather` apart. */
export class Outbox {
  private events: Json[] = [];
  private dropped = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly term: number, private readonly line: string, private readonly gatherMs: number, private readonly send: Sender) {}

  push(event: Json): void {
    this.events.push(event);
    while (this.events.length > KEPT_EVENTS) {
      this.events.splice(Math.max(0, this.events.findIndex((one) => one.type === "frame")), 1);
      this.dropped += 1;
    }
    if (!this.timer) this.flush();
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.events = [];
  }

  private flush(): void {
    this.timer = null;
    if (!this.events.length) return;
    const { events, dropped } = this;
    this.events = [];
    this.dropped = 0;
    this.timer = setTimeout(() => this.flush(), this.gatherMs);
    // `now` lets the platform put the times right when this clock is wrong.
    this.send({ type: "line", method: "line.heard", params: { term: this.term, line: this.line, now: Date.now(), events, dropped } });
  }
}

/** Keeps the lines of the current assignment. */
export class LineKeeper {
  private stopCurrent: (() => void) | null = null;

  constructor(
    private readonly openSocket: SocketFactory,
    private readonly send: Sender,
    private readonly logger?: Logger,
    private readonly timing: LineTiming = LINE_TIMING,
  ) {}

  /** Take up an assignment in place of the one before. */
  keep({ term, lines }: KeepLines): void {
    this.stop();
    const abort = new AbortController();
    const outboxes: Outbox[] = [];
    const health: Health[] = [];
    for (const { id, recipe } of lines) {
      const outbox = new Outbox(term, id, recipe.gatherMs ?? 1000, this.send);
      // Down until its opening is done: a beat before that must not claim otherwise.
      const state: Health = { line: id, connected: false, error: "not connected yet" };
      outboxes.push(outbox);
      health.push(state);
      this.run(id, recipe, outbox, state, abort.signal).catch((error) => {
        state.connected = false;
        state.error = reasonOf(error);
        this.logger?.warn(`PRiSM line ${id} failed`, error);
      });
    }
    const beat = setInterval(() => {
      for (const { line, connected, error } of health) this.send({ type: "ha", method: "ha.status", params: { term, connection: line, connected, error } });
    }, this.timing.heartbeatMs);
    this.stopCurrent = () => {
      clearInterval(beat);
      abort.abort();
      for (const outbox of outboxes) outbox.stop();
    };
  }

  /** Drop the assignment, and with it the tokens it carried. */
  stop(): void {
    this.stopCurrent?.();
    this.stopCurrent = null;
  }

  private async run(id: string, recipe: Recipe, outbox: Outbox, health: Health, signal: AbortSignal): Promise<void> {
    const { transport } = recipe;
    const addresses = transport.kind === "websocket" ? transport.urls.length : 1;
    let attempts = 0;
    // The address that worked last goes first, so one that cannot be reached costs its wait only once.
    let first = 0;
    while (!signal.aborted) {
      let failures: Failure[] = [];
      for (let turn = 0; turn < addresses && !signal.aborted; turn++) {
        const address = (first + turn) % addresses;
        const connection = new Connection();
        const gone = () => { connection.end("stopped"); connection.close(); };
        signal.addEventListener("abort", gone);
        let sequence = 0;
        // Home Assistant, for one, wants the id of each command larger than the last.
        const say = (wire: WireFrame) => {
          const frame = fromWire(wire);
          connection.send(typeof frame === "string" && frame.includes(SEQUENCE) ? frame.replaceAll(SEQUENCE, String(++sequence)) : frame);
        };
        try {
          await this.connect(transport, address, connection);
          await open(recipe, connection, say);
          if (signal.aborted) return;
          first = address;
          attempts = 0;
          failures = [];
          outbox.push({ type: "open", at: Date.now() });
          health.connected = true;
          health.error = null;
          const reason = await listen(recipe, connection, say, outbox).catch(reasonOf);
          if (signal.aborted) return;
          this.logger?.warn(`PRiSM line ${id} ended: ${reason}`);
          outbox.push({ type: "closed", at: Date.now(), reason });
          health.connected = false;
          health.error = reason;
          break;
        } catch (error) {
          if (signal.aborted) return;
          const failure = error instanceof Failure ? error : new Failure(reasonOf(error), false);
          this.logger?.warn(`PRiSM line ${id} could not open: ${failure.message}`);
          failures.push(failure);
        } finally {
          signal.removeEventListener("abort", gone);
          gone();
        }
      }
      attempts += 1;
      let retry = this.timing.retryMs;
      if (failures.length) {
        // Down is only said once every address has had its turn. The one that got furthest says why.
        const worst = failures.reduce((a, b) => (Number(b.slow) - Number(a.slow) || b.step - a.step) >= 0 ? b : a);
        if (worst.slow) retry = this.timing.refusedRetryMs;
        const reason = failures.map((failure) => failure.message).join("; ");
        outbox.push({ type: "refused", at: Date.now(), step: worst.step, reason, ...(worst.frame === undefined ? {} : { frame: toWire(worst.frame) }) });
        health.connected = false;
        health.error = reason;
      }
      await pause(Math.min(retry[0] * 2 ** Math.min(attempts - 1, 16), retry[1]), signal);
    }
  }

  private connect(transport: Transport, address: number, connection: Connection): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no answer in time")), this.timing.connectMs);
      const up = () => { clearTimeout(timer); resolve(); };
      const down = (reason: string) => { clearTimeout(timer); connection.end(reason); reject(new Error(reason)); };
      if (transport.kind === "websocket") {
        const socket: SocketLike & { binaryType?: string } = this.openSocket(transport.urls[address]!, {});
        socket.binaryType = "arraybuffer";
        connection.send = (frame) => socket.send(frame as string);
        connection.close = () => {
          down("stopped");
          try { socket.close(1000, "done"); } catch { /* Already closed. */ }
        };
        socket.addEventListener("open", up);
        socket.addEventListener("message", (event) => {
          const data: unknown = event?.data;
          connection.hear(typeof data === "string" ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(data as Uint8Array));
        });
        socket.addEventListener("error", (event) => down(reasonOf(event?.error ?? event?.message)));
        socket.addEventListener("close", () => down("the connection ended"));
        return;
      }
      const { host, port, framing } = transport;
      const socket: Socket = transport.tls ? connectTls({ host, port, servername: host }, up) : connectTcp({ host, port }, up);
      let buffer: Uint8Array = new Uint8Array();
      connection.send = (frame) => void socket.write(frame);
      connection.close = () => { down("stopped"); socket.destroy(); };
      socket.on("data", (chunk: Buffer) => {
        try {
          const read = cut(buffer.length ? Buffer.concat([buffer, chunk]) : new Uint8Array(chunk), framing);
          buffer = read.rest;
          for (const frame of read.frames) connection.hear(frame);
        } catch (error) {
          connection.end(reasonOf(error));
          socket.destroy();
        }
      });
      socket.on("error", (error) => down(reasonOf(error)));
      socket.on("close", () => down("the connection ended"));
    });
  }
}

async function open(recipe: Recipe, connection: Connection, say: (frame: WireFrame) => void): Promise<void> {
  const deadline = Date.now() + (recipe.openingTimeoutMs ?? OPENING_TIMEOUT_MS);
  for (const [step, turn] of recipe.opening.entries()) {
    if (turn.await) {
      const frame = await connection.next(deadline - Date.now()).catch((error) => {
        throw new Failure(`ended before it was open: ${reasonOf(error)}`, true, step);
      });
      if (frame === null) throw new Failure("the opening took too long", true, step);
      if (!matches(turn.await, frame)) throw new Failure("the opening heard something else than it expects", true, step, frame);
    }
    if (turn.send !== undefined) say(turn.send);
  }
}

/** Listen until the connection ends, and answer why it did. */
async function listen(recipe: Recipe, connection: Connection, say: (frame: WireFrame) => void, outbox: Outbox): Promise<string> {
  const every = recipe.keepAlive ? Math.max(recipe.keepAlive.everyMs, 1000) : Infinity;
  const silent = recipe.silentMs && recipe.silentMs > 0 ? recipe.silentMs : Infinity;
  let beat = Date.now() + every;
  let deadline = Date.now() + silent;
  while (true) {
    const frame = await connection.next(Math.min(beat, deadline) - Date.now());
    const now = Date.now();
    if (frame !== null) {
      deadline = now + silent;
      if (!recipe.ignore?.some((matcher) => matches(matcher, frame))) outbox.push({ type: "frame", at: now, frame: toWire(frame) });
    } else if (now >= deadline) return "nothing heard for too long";
    if (now >= beat) {
      beat = now + every;
      say(recipe.keepAlive!.send);
    }
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });
}
