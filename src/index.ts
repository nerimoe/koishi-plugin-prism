import { LineKeeper, parseKeepLines, type KeepLines } from "./lines.js";
import { h, Schema } from "koishi";
import packageMetadata from "../package.json";

export { LineKeeper } from "./lines.js";
export type { KeepLines } from "./lines.js";

export const name = "prism";
export const version = packageMetadata.version;

// Only how to reach the shop is configured here. What the commands do, who may
// use them and what the bot says are the platform's: the bot's settings live
// on its resource page in PRiSM.
export const Config: Schema<PrismKoishiPluginConfig> = Schema.object({
  baseUrl: Schema.string().required().description("PRiSM 后端地址，例如 https://link.neri.moe"),
  shopCode: Schema.string().description("可选：店铺编号。接入凭据已经指明店铺，无需填写；旧配置仍认。"),
  integrationToken: Schema.string().role("secret").required().description("集成 API Token；其余设置在 PRiSM 商户工作台 → 资源 → 这个 Bot → Bot 设置"),
  syncNames: Schema.boolean().default(true).description("定期读取 Bot 所在群的成员昵称，补全店里玩家的名字（只保留本店玩家）"),
});

export function apply(ctx: any, config: PrismKoishiPluginConfig): void {
  applyPrismKoishiPlugin(ctx, config);
}

export class PrismBotClientError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    public readonly status: number,
    public readonly body: unknown,
  ) {
    super(message);
    this.name = "PrismBotClientError";
  }
}

export type PrismKoishiPluginConfig = {
  /**
   * How the chat names a player: an adapter subject and provider to a nickname
   * (e.g. from the current group's member list). Without it, the platform's
   * display name is used.
   */
  resolveDisplayName?: (subject: string, provider: string) => Promise<string | null | undefined> | string | null | undefined;
  shopCode?: string;
  baseUrl?: string;
  integrationToken?: string;
  /** Opens the platform connection; defaults to Koishi's `ctx.http.ws`. Mainly for tests. */
  socket?: SocketFactory;
  /** Plain HTTP POST, used only by `api测速`; defaults to Koishi's `ctx.http`. Mainly for tests. */
  httpPost?: HttpPost;
  /** Opens the WebSockets of the lines the platform has this bot keep; defaults to Koishi's `ctx.http.ws`. Mainly for tests. */
  lineSocket?: SocketFactory;
  /**
   * Read the members of every group the bots are in and tell the platform what
   * each is called, so a shop's players get their chat names even when they
   * never send the bot a command. On by default; `false` turns it off.
   */
  syncNames?: boolean;
  /** When the first name read runs after starting; a minute by default. Mainly for tests. */
  nameSyncFirstMs?: number;
};

/** A plain HTTP POST answering with its status, headers and decoded body. */
export type HttpPost = (url: string, headers: Record<string, string>, body: unknown) => Promise<{ status: number; headers: Headers; data: any }>;

/** One timed call: the whole round trip, the server's own share when it says, and the Cloudflare edge it went through. */
export type Timing = { ms: number; serverMs: number | null; colo?: string | null };

/** The parts of a WebSocket the plugin uses; both `ws` and browser sockets fit. */
export type SocketLike = {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open" | "message" | "close" | "error", listener: (event: any) => void): void;
};

export type SocketFactory = (url: string, headers: Record<string, string>) => SocketLike;

export type KoishiCommandBuilder = {
  action(handler: (context: KoishiActionContext, ...args: any[]) => Promise<string> | string): KoishiCommandBuilder;
};

export type KoishiLikeContext = {
  command(name: string, description: string): KoishiCommandBuilder;
  logger?(name: string): { warn(...args: unknown[]): void };
  bots?: Array<{
    platform: string;
    isActive: boolean;
    sendMessage(channelId: string, content: string): Promise<unknown>;
    sendPrivateMessage(userId: string, content: string): Promise<unknown>;
    /** Koishi's paged lists: the groups the bot is in, and a group's members. */
    getGuildList?(next?: string): Promise<{ data: Array<{ id: string }>; next?: string }>;
    getGuildMemberList?(guildId: string, next?: string): Promise<{ data: GuildMember[]; next?: string }>;
  }>;
  on?(event: "dispose", listener: () => void): void;
};

export type KoishiActionContext = {
  session: {
    platform?: string;
    isDirect?: boolean;
    userId: string;
    channelId?: string;
    messageId?: string;
    timestamp?: number;
    senderName?: string;
    username?: string;
    bot?: {
      platform?: string;
      getUser?(id: string): Promise<{ name?: string }>;
      /** Send to this bot's channels by id; `private:<user>` for a private chat. */
      broadcast?(channels: string[], content: string): Promise<unknown>;
    };
  };
};

/**
 * Every command the platform runs, as Koishi registers it. The command's name
 * is its first word; a `target:user` argument names whom it is for and is
 * sent apart from the rest. What each does is `resources/bot-commands.ts` in
 * PRiSM.
 */
const COMMANDS: Array<[declaration: string, description: string]> = [
  ["bind <code:string>", "绑定网页登录账号到当前平台身份"],
  // Instructions already handed to players may still say prism.bind.
  ["prism.bind <code:string>", "绑定网页登录账号到当前平台身份（旧命令，同 bind）"],
  ["login [target:user]", "开启玩家计费场次"],
  ["入场 [target:user]", "入场"],
  ["mahjong <tableId> [target:user]", "加入指定麻将桌"],
  ["上桌 [tableId] [target:user]", "加入指定麻将桌"],
  ["下桌 [tableId] [target:user]", "离开当前所在麻将桌"],
  ["麻将列表", "查看麻将机状态与别名"],
  ["库存 [shop:text]", "查看小卖铺库存，可指定一台小卖铺"],
  // Names may hold spaces, so the platform reads the whole line.
  ["补货 [input:text]", "给小卖铺商品补货（店员）：补货 [小卖铺] 商品 数量"],
  ["logout [target:user]", "结算玩家计费场次"],
  ["billing [target:user]", "预览玩家结账费用"],
  ["wallet [target:user]", "查看玩家钱包"],
  ["items [target:user]", "查看玩家资产"],
  ["list [name:text]", "查看在店玩家，或某个资源、某个计费方案上的玩家"],
  ["show [deviceId]", "查看设备电源状态"],
  ["history [target:user]", "查看玩家历史"],
  ["lock", "向本店门锁发送开门指令"],
  ["on <deviceRef>", "请求启动指定设备电源"],
  ["off <deviceRef>", "请求关闭指定设备电源"],
  ["keep <deviceRef>", "延迟闲置设备的自动关机"],
  ["coin <deviceRef> [count]", "请求向指定设备投币"],
  ["scan <deviceRef>", "使用当前玩家绑定的 Aime 卡刷卡"],
  ["redeem <code>", "兑换 PRiSM 礼物码"],
  ["add <target:user> <free:number> [paid:number]", "增加玩家余额"],
  ["addx <target:user> <amount:number>", "增加玩家付费余额"],
  ["del <target:user> <amount:number>", "扣除玩家余额"],
  ["overwrite <target:user> <amount:number> [reason:text]", "覆盖结账金额并立即结账"],
];

export function applyPrismKoishiPlugin(ctx: KoishiLikeContext, config: PrismKoishiPluginConfig): void {
  const service = new PrismKoishiService(ctx, config);
  const quoted = (context: KoishiActionContext, message: string) => {
    if (!message) return "";
    return context.session?.messageId ? `${h("quote", { id: context.session.messageId })}${message}` : message;
  };

  for (const [declaration, description] of COMMANDS) {
    const [name, ...params] = declaration.split(" ");
    const targetAt = params.findIndex((param) => param.includes(":user"));
    ctx.command(declaration, description).action(async (context, ...args) =>
      quoted(context, await service.run(name!, context, args, targetAt)));
  }

  ctx.command("api测速 [count:number]", "测试 Bot 走 HTTP 到 PRiSM 的延迟").action(async (context, count) =>
    quoted(context, await service.benchmarkApi(context, count)));
  ctx.command("ws测速 [count:number]", "测试 Bot 走 WebSocket 到 PRiSM 的延迟").action(async (context, count) =>
    quoted(context, await service.benchmarkWs(context, count)));
  // The Bot's own version stays visible while the platform is out of reach.
  ctx.command("versions", "查看 Bot 版本与 PRiSM 后端的部署").action(async (context) =>
    quoted(context, await service.versions()));

  ctx.on?.("dispose", () => service.dispose());
}

/* --------------------------- platform connection --------------------------- */

const SOCKET_OPEN = 1;
const REQUEST_TIMEOUT_MS = 30_000;
const PING_MS = 30_000;
const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

const UNREACHABLE = "操作失败，暂时连不上服务器。";
const TIMED_OUT = "服务器没有及时回应，请稍后确认结果";

/** A player as the platform names one in what it says; `name` on an identity is what that platform calls them. */
type MessagePlayer = { playerId: string; displayName: string | null; identities: Array<{ provider: string; subject: string; name?: string }> };

/** A group member as a Koishi adapter lists one. */
type GuildMember = { user?: { id?: string; name?: string; nick?: string }; nick?: string; name?: string };

/** How often the bots' group members are read again for their names. */
const NAME_SYNC_MS = 6 * 60 * 60_000;
/** The first read waits for the connection to settle. */
const NAME_SYNC_FIRST_MS = 60_000;
/** Names per report; the platform takes at most 500. */
const NAMES_PER_REPORT = 200;

/**
 * What the platform writes for a bot to say (PRiSM's core `bot-message.ts`):
 * text, and players the bot names as its chat knows them. A segment of a kind
 * this version does not know is said by its `text`, if it has one.
 */
type BotMessage = Array<{ text?: string; player?: MessagePlayer; image?: string }>;

/** Something to say: the answer to a command (`replyTo`) or the shop's news. `done`: nothing more comes for the command. */
export type SayFrame = { message: BotMessage; replyTo?: string; to?: string; done?: boolean };

type ChatIdentity = { provider: string; subject: string; name?: string };

/** A player's command as the platform runs it. */
type CommandFrame = { name: string; args: string[]; from: ChatIdentity; target?: ChatIdentity; channel: string; sentAt?: number };

type SocketReply = { status: number; body: any; serverMs?: number | null };

type Schedule = { id: string; text: string; time: string; additionalTimes?: string[]; to: string[]; date?: string; weekdays?: number[] };

/** Said when connecting: everything on the connection is PRiSM's node protocol (JSON-RPC 2.0), as its machines speak it. */
const PROTOCOL_HEADER = { "X-PRiSM-Node-Protocol": "1" };
/** How long a platform gets to answer hello before the log says it is probably too old. */
const HELLO_ANSWER_MS = 15_000;

/**
 * The one connection to PRiSM. A command goes out as a `chat.command` request;
 * the platform says things for it in `chat.say` notifications that name it, and
 * answers the request once there is no more. The shop's news comes as
 * `chat.say` naming none. While it is down a command fails at once: queueing a
 * checkout or a top-up to run later would make players repeat it.
 */
export class PrismSocket {
  private socket: SocketLike | null = null;
  private readonly pending = new Map<string, { resolve(value: SocketReply): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  /** Commands still being answered, by id. */
  private readonly listening = new Map<string, (say: SayFrame | null) => void>();
  private retryMs = FIRST_RETRY_MS;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastHeard = 0;
  private helloTimer?: ReturnType<typeof setTimeout>;
  private scheduleTimer?: ReturnType<typeof setTimeout>;
  private readonly pendingDeliveries = new Map<string, { date: string; timer?: ReturnType<typeof setTimeout> }>();
  private readonly sentDate = new Map<string, string>();
  private stopped = false;
  private sequence = 0;
  private readonly pongWaiters: Array<() => void> = [];

  constructor(
    private readonly open: SocketFactory,
    private readonly url: string,
    private readonly token: string,
    /** What this bot can do besides sending commands. */
    private readonly features: () => string[],
    /** The shop's news: something to say that answers no command. */
    private readonly onNews: (say: SayFrame) => boolean | Promise<boolean>,
    private readonly logger?: { warn(...args: unknown[]): void },
    /**
     * `onLines`: the platform asked this bot to keep these lines and no others, or with null none.
     * `onClose`: the connection is gone, and with it the platform's idea of what this bot keeps.
     */
    private readonly hooks?: { onLines(lines: KeepLines | null): void; onClose(): void },
  ) {}

  /** Send a notification if the connection is up; a report made while it is down is dropped, as the platform has forgotten the assignment by then. */
  send(method: string, params: Record<string, unknown>): void {
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) return;
    try {
      socket.send(rpc({ method, params }));
    } catch {
      // The connection went between the check and the send.
    }
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.stopSchedules();
    clearTimeout(this.helloTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.socket?.close(1000, "dispose");
    this.socket = null;
    this.failPending();
  }

  private connect(): void {
    let socket: SocketLike;
    try {
      socket = this.open(this.url, { Authorization: `Bearer ${this.token}`, ...PROTOCOL_HEADER });
    } catch (error) {
      this.logger?.warn("PRiSM connection failed", error);
      this.reconnectLater();
      return;
    }
    this.socket = socket;
    socket.addEventListener("open", () => {
      this.lastHeard = Date.now();
      this.retryMs = FIRST_RETRY_MS;
      this.greet();
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        // Two missed pings: the connection is gone even if no close arrived.
        if (Date.now() - this.lastHeard > PING_MS * 2) socket.close(4000, "silent");
        else if (socket.readyState === SOCKET_OPEN) socket.send("ping");
      }, PING_MS);
    });
    socket.addEventListener("message", (event) => { if (this.socket === socket) this.receive(String(event?.data ?? "")); });
    socket.addEventListener("close", () => {
      if (this.socket !== socket) return;
      this.socket = null;
      this.stopSchedules();
      clearTimeout(this.helloTimer);
      if (this.pingTimer) clearInterval(this.pingTimer);
      this.failPending();
      // The platform forgets what this bot keeps with the connection; it is asked again after hello.
      this.hooks?.onClose();
      this.reconnectLater();
    });
    socket.addEventListener("error", (error) => this.logger?.warn("PRiSM connection error", error?.message ?? error));
  }

  /** Hello: on connecting, and again when the platform says the bot's settings changed, so it rereads them. */
  private greet(): void {
    clearTimeout(this.scheduleTimer);
    clearTimeout(this.helloTimer);
    this.helloTimer = setTimeout(() => this.logger?.warn("PRiSM did not answer: this plugin needs a platform that speaks the node protocol"), HELLO_ANSWER_MS);
    this.send("node.hello", { version, model: "koishi", features: ["chat.command", ...this.features()] });
  }

  private reconnectLater(): void {
    if (this.stopped) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
  }

  private failPending(): void {
    for (const [, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(unreachable());
    }
    this.pending.clear();
    for (const [, onSay] of this.listening) onSay(null);
    this.listening.clear();
  }

  private cancelDelivery(key: string): void {
    clearTimeout(this.pendingDeliveries.get(key)?.timer);
    this.pendingDeliveries.delete(key);
  }

  private stopSchedules(): void {
    clearTimeout(this.scheduleTimer);
    for (const key of this.pendingDeliveries.keys()) this.cancelDelivery(key);
  }

  private sendScheduled(rule: Schedule, to: string, date: string, time: string): void {
    const key = JSON.stringify([rule.id, to, time]);
    if (this.sentDate.get(key) === date || this.pendingDeliveries.get(key)?.date === date) return;
    const pending: { date: string; timer?: ReturnType<typeof setTimeout> } = { date };
    this.pendingDeliveries.set(key, pending);
    const attempt = async (retry: boolean) => {
      let delivered = false;
      try {
        delivered = await this.onNews({ to, message: [{ text: rule.text }] });
      } catch (error) {
        this.logger?.warn(`PRiSM announcement to ${to} failed`, error);
      }
      if (this.pendingDeliveries.get(key) !== pending) return;
      if (delivered || retry) {
        this.sentDate.set(key, date);
        this.pendingDeliveries.delete(key);
      } else {
        pending.timer = setTimeout(() => void attempt(true), 60_000);
      }
    };
    void attempt(false);
  }

  private schedule(rules: Schedule[], timeZone: string): void {
    clearTimeout(this.scheduleTimer);
    const active = new Map(rules.map(rule => [rule.id, rule]));
    const stillScheduled = (key: string) => {
      const [id, to, time] = JSON.parse(key) as [string, string, string];
      const rule = active.get(id);
      return rule?.to.includes(to) && (rule.time === time || rule.additionalTimes?.includes(time));
    };
    for (const key of this.pendingDeliveries.keys()) if (!stillScheduled(key)) this.cancelDelivery(key);
    for (const key of this.sentDate.keys()) if (!stillScheduled(key)) this.sentDate.delete(key);
    if (!rules.length) return;
    const clock = new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hourCycle: "h23", hour: "2-digit", minute: "2-digit",
    });
    const tick = () => {
      const parts = Object.fromEntries(clock.formatToParts(Date.now()).map(part => [part.type, part.value]));
      const date = `${parts.year}-${parts.month}-${parts.day}`;
      const weekday = new Date(date + "T00:00:00Z").getUTCDay();
      const time = `${parts.hour}:${parts.minute}`;
      for (const rule of rules) {
        if ((rule.time !== time && !rule.additionalTimes?.includes(time)) || (rule.date && rule.date !== date)
          || (rule.weekdays && !rule.weekdays.includes(weekday))) continue;
        for (const to of rule.to) this.sendScheduled(rule, to, date, time);
      }
      arm();
    };
    const arm = () => { this.scheduleTimer = setTimeout(tick, 60000 - Date.now() % 60000); };
    arm();
  }

  private receive(raw: string): void {
    this.lastHeard = Date.now();
    if (raw === "pong") {
      this.pongWaiters.shift()?.();
      return;
    }
    let frame: any;
    try {
      frame = JSON.parse(raw);
    } catch {
      return;
    }
    if (!frame || typeof frame !== "object") return;
    if (typeof frame.method === "string") this.told(frame.method, frame.params ?? {});
    else if (typeof frame.id === "string") this.answered(frame.id, frame.result, frame.error);
  }

  /** Something the platform says on its own. */
  private told(method: string, params: any): void {
    if (method === "chat.say" && Array.isArray(params.message)) {
      const say = params as SayFrame;
      if (typeof say.replyTo === "string") this.listening.get(say.replyTo)?.(say);
      else this.onNews(say);
    } else if (method === "node.setConfig") {
      clearTimeout(this.helloTimer);
      if (Array.isArray(params.schedules?.rules)) this.schedule(params.schedules.rules, params.schedules.timeZone);
    } else if (method === "node.configChanged") {
      // The bot's settings changed: hello again, so the platform rereads what this bot announces.
      this.greet();
    } else if (method === "line.keep" || method === "line.drop") {
      // An assignment that cannot be read is as good as none.
      const lines = method === "line.keep" ? parseKeepLines(params) : null;
      try {
        this.hooks?.onLines(lines);
      } catch (error) {
        this.logger?.warn("PRiSM lines failed", error);
      }
    }
  }

  /** The platform's answer to a request of this bot's. */
  private answered(id: string, result: any, error: any): void {
    const onSay = this.listening.get(id);
    if (onSay) {
      // All that was to be said for the command has been said.
      this.listening.delete(id);
      onSay(error ? null : { message: [], replyTo: id, done: true });
      return;
    }
    const waiter = this.pending.get(id);
    if (!waiter) return;
    this.pending.delete(id);
    clearTimeout(waiter.timer);
    if (error) waiter.reject(new PrismBotClientError(String(error.message ?? "Request refused"), "REQUEST_REFUSED", 400, error));
    else waiter.resolve({ status: Number(result?.status) || 500, body: result?.body, serverMs: typeof result?.serverMs === "number" ? result.serverMs : null });
  }

  private nextId(): string {
    return `${Date.now().toString(36)}-${(this.sequence++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }

  /**
   * Send a command; `onSay` hears each thing the platform says for it, or
   * null once the connection is gone. False while the connection is down.
   */
  command(frame: CommandFrame, onSay: (say: SayFrame | null) => void): boolean {
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) return false;
    const id = this.nextId();
    this.listening.set(id, onSay);
    try {
      socket.send(rpc({ id, method: "chat.command", params: frame }));
    } catch {
      this.listening.delete(id);
      return false;
    }
    // Words that never come are not waited for forever.
    setTimeout(() => this.listening.delete(id), REQUEST_TIMEOUT_MS * 2);
    return true;
  }

  /** One heartbeat round trip in milliseconds: the network to the platform and nothing else. */
  ping(): Promise<number> {
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) return Promise.reject(unreachable());
    return new Promise((resolve, reject) => {
      const startedAt = performance.now();
      const timer = setTimeout(() => {
        const index = this.pongWaiters.indexOf(answered);
        if (index >= 0) this.pongWaiters.splice(index, 1);
        reject(new PrismBotClientError("服务器没有及时回应", "API_TIMEOUT", 0, {}));
      }, REQUEST_TIMEOUT_MS);
      const answered = () => {
        clearTimeout(timer);
        resolve(performance.now() - startedAt);
      };
      this.pongWaiters.push(answered);
      socket.send("ping");
    });
  }

  /** A platform route over the connection: the version and the speed tests, which measure exactly that. */
  request(frame: { method: "GET" | "POST"; path: string; body?: unknown }): Promise<SocketReply> {
    const socket = this.socket;
    if (!socket || socket.readyState !== SOCKET_OPEN) return Promise.reject(unreachable());
    const id = this.nextId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PrismBotClientError(TIMED_OUT, "API_TIMEOUT", 0, {}));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      try {
        socket.send(rpc({ id, method: "api.request", params: frame }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(unreachable());
      }
    });
  }
}

/** One JSON-RPC 2.0 message. */
const rpc = (message: Record<string, unknown>) => JSON.stringify({ jsonrpc: "2.0", ...message });

function unreachable() {
  return new PrismBotClientError("暂时连不上服务器", "API_UNREACHABLE", 0, {});
}

function replyError(status: number, body: any) {
  const err = body && typeof body === "object" && typeof body.error === "object" ? body.error : {};
  return new PrismBotClientError(
    typeof err.message === "string" ? err.message : `Backend request failed with HTTP ${status}.`,
    typeof err.code === "string" ? err.code : `HTTP_${status}`,
    status,
    body ?? {},
  );
}

const data = (body: any) => (body && typeof body === "object" && Object.hasOwn(body, "data") ? body.data : body);

/**
 * The platform connection URL. The credential names the shop, as a device's
 * token names its machine at `/io/ws`, so nothing identifying is in the path.
 */
export function platformSocketUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "").replace(/^http/i, "ws");
  return `${base}/integration/ws`;
}

/* ------------------------------- service ----------------------------------- */

class PrismKoishiService {
  private readonly logger?: { warn(...args: unknown[]): void };
  private readonly socket: PrismSocket;
  private readonly keeper: LineKeeper | null = null;
  private readonly post: HttpPost;
  /** The shop's code, for the HTTP speed test; read from the platform when first needed. */
  private shopCode: string | null;
  /** News still being said; each waits for the one before, so channels read it in order. */
  private announcing: Promise<void> = Promise.resolve();

  constructor(private readonly ctx: KoishiLikeContext, private readonly options: PrismKoishiPluginConfig) {
    this.logger = ctx.logger?.("prism");
    if (!options.baseUrl || !options.integrationToken) {
      throw new Error("PRiSM Koishi plugin requires 'baseUrl' and 'integrationToken'.");
    }
    this.shopCode = options.shopCode ?? null;
    const open: SocketFactory = options.socket ?? ((url, headers) => {
      const http = (ctx as any).http;
      if (!http?.ws) throw new Error("Koishi http service with WebSocket support is required.");
      return http.ws(url, { headers });
    });
    // A line is opened the way the platform is reached, unless a test stands in for the platform and
    // says nothing about lines: then there is no keeping them to offer.
    const openLine: SocketFactory | null = options.lineSocket ?? (options.socket ? null : open);
    if (openLine) this.keeper = new LineKeeper(openLine, (method, params) => this.socket.send(method, params), this.logger);
    this.socket = new PrismSocket(
      open,
      platformSocketUrl(options.baseUrl),
      options.integrationToken,
      // Saying it can keep lines is what makes the platform consider this bot; the platform decides.
      () => (this.keeper ? ["line.keep"] : []),
      (say) => {
        const delivery = this.announcing.then(() => this.announce(say)).catch(error => {
          this.logger?.warn("PRiSM announcement failed", error);
          return false;
        });
        this.announcing = delivery.then(() => {});
        return delivery;
      },
      this.logger,
      this.keeper
        ? { onLines: (lines) => (lines ? this.keeper!.keep(lines) : this.keeper!.stop()), onClose: () => this.keeper!.stop() }
        : undefined,
    );
    this.post = options.httpPost ?? (async (url, headers, body) => {
      const http = (ctx as any).http;
      if (typeof http !== "function") throw new PrismBotClientError("HTTP 测速需要 Koishi 的 http 服务", "HTTP_UNAVAILABLE", 0, {});
      const response = await http(url, {
        method: "POST", headers, data: body, keepAlive: true, timeout: REQUEST_TIMEOUT_MS, validateStatus: () => true,
      });
      return { status: response.status, headers: response.headers, data: response.data };
    });
    this.socket.start();
    this.scheduleNames(options.nameSyncFirstMs ?? NAME_SYNC_FIRST_MS);
  }

  dispose(): void {
    if (this.nameTimer) clearTimeout(this.nameTimer);
    this.keeper?.stop();
    this.socket.stop();
  }

  private nameTimer: ReturnType<typeof setTimeout> | null = null;

  /** Read names now and then, from the first read on, unless turned off. */
  private scheduleNames(delay: number): void {
    if (this.options.syncNames === false) return;
    this.nameTimer = setTimeout(() => {
      void this.syncNames()
        .catch((error) => this.logger?.warn("PRiSM name sync failed", error))
        .finally(() => this.scheduleNames(NAME_SYNC_MS));
    }, delay);
  }

  /**
   * Every group each bot is in, member by member: what the platform calls them
   * (their nickname, not a group card, which differs from group to group),
   * sent to the platform in batches. The platform keeps the names of the
   * shop's players among them and ignores everyone else.
   */
  async syncNames(): Promise<number> {
    const names = new Map<string, { provider: string; subject: string; name: string }>();
    for (const bot of this.ctx.bots ?? []) {
      if (!bot.isActive || !bot.getGuildList || !bot.getGuildMemberList) continue;
      const provider = String(bot.platform || "").toLowerCase();
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(provider)) continue;
      for await (const guild of pages((next) => bot.getGuildList!(next))) {
        for await (const member of pages((next) => bot.getGuildMemberList!(guild.id, next))) {
          const subject = String(member.user?.id ?? "").trim();
          const name = String(member.user?.name || member.user?.nick || member.name || member.nick || "").trim();
          if (subject && name) names.set(`${provider}:${subject}`, { provider, subject, name });
        }
      }
    }
    const list = [...names.values()];
    for (let start = 0; start < list.length; start += NAMES_PER_REPORT)
      this.socket.send("chat.names", { names: list.slice(start, start + NAMES_PER_REPORT) });
    return list.length;
  }

  /* ----------------------------- commands -------------------------------- */

  /**
   * Hand a command to the platform and answer with the first thing it says
   * back where the command was said; anything else it says for the command
   * (a receipt to staff, a door code) is sent as it comes.
   */
  async run(name: string, context: KoishiActionContext, rawArgs: unknown[], targetAt: number): Promise<string> {
    const from = await this.sender(context);
    if (!from) return "无法获取发送人的平台身份";
    const target = targetAt >= 0 ? await this.target(from, rawArgs[targetAt], context) : null;
    const args = rawArgs.filter((_, index) => index !== targetAt).map((arg) => (arg == null ? "" : String(arg).trim()));
    while (args.length && !args.at(-1)) args.pop();
    const session = context.session;
    const channel = session.isDirect || !session.channelId ? `private:${from.subject}` : `${from.provider}:${session.channelId}`;
    const sentAt =
      typeof session.timestamp === "number" && Number.isFinite(session.timestamp) && session.timestamp > 0
        ? Math.trunc(session.timestamp)
        : undefined;
    return new Promise<string>((resolve) => {
      let answered = false;
      let saying: Promise<void> = Promise.resolve();
      const answer = (text: string) => {
        if (answered) return;
        answered = true;
        clearTimeout(timer);
        resolve(text);
      };
      const timer = setTimeout(() => answer(TIMED_OUT), REQUEST_TIMEOUT_MS);
      const sent = this.socket.command({
        name,
        args,
        from,
        ...(target ? { target } : {}),
        channel,
        ...(sentAt !== undefined ? { sentAt } : {}),
      }, (say) => {
        if (!say) return answer(UNREACHABLE);
        saying = saying.then(async () => {
          const text = await this.render(say.message, from.provider);
          if (!text) {
            if (say.done && !answered) answer("");
            return;
          }
          if (!answered && (!say.to || say.to === channel)) return answer(text);
          await this.deliver(say.to ?? channel, text, context);
          if (say.done && !answered) answer("");
        }).catch((error) => this.logger?.warn("PRiSM reply failed", error));
      });
      if (!sent) answer(UNREACHABLE);
    });
  }

  /** Who sent the command, as the platform knows chat identities. */
  private async sender(context: KoishiActionContext): Promise<ChatIdentity | null> {
    const subject = String(context.session?.userId ?? "").trim();
    const provider = String(context.session?.platform || context.session?.bot?.platform || "").trim().toLowerCase();
    if (!subject || !/^[a-z][a-z0-9_-]{0,63}$/.test(provider)) return null;
    let name = context.session?.username || context.session?.senderName || subject;
    try {
      const user = await context.session?.bot?.getUser?.(subject);
      if (user?.name) name = user.name;
    } catch {
      // The id is enough.
    }
    return { provider, subject, name };
  }

  /** Whom a `target:user` argument names (`platform:id`, or an id on the sender's platform), and what the chat calls them. */
  private async target(from: ChatIdentity, raw: unknown, context: KoishiActionContext): Promise<ChatIdentity | null> {
    const text = String(raw ?? "").trim();
    if (!text) return null;
    const separator = text.indexOf(":");
    const provider = separator > 0 ? text.slice(0, separator).toLowerCase() : from.provider;
    const subject = separator > 0 ? text.slice(separator + 1) : text;
    if (!subject) return null;
    let name = subject;
    try {
      const user = provider === from.provider ? await context.session?.bot?.getUser?.(subject) : null;
      if (user?.name) name = user.name;
    } catch {
      // The id is enough.
    }
    return { provider, subject, name };
  }

  /** Somewhere else than where the command was said: a private chat through the same bot, otherwise a channel. */
  private async deliver(to: string, text: string, context: KoishiActionContext): Promise<void> {
    if (to.startsWith("private:")) await context.session?.bot?.broadcast?.([to], text);
    else await this.sendTo(to, text);
  }

  /**
   * `platform:channel` or `platform:private:user`, through that platform's first
   * online bot: this needs neither Koishi's channel database nor its broadcast list.
   */
  private async sendTo(target: string, text: string): Promise<boolean> {
    try {
      const separator = target.indexOf(":");
      if (separator < 1 || separator === target.length - 1) throw new Error(`无效的播报频道：${target}`);
      const platform = target.slice(0, separator), channel = target.slice(separator + 1);
      if (channel === "private:") throw new Error(`无效的私聊目标：${target}`);
      const bot = this.ctx.bots?.find((candidate) => candidate.platform === platform && candidate.isActive);
      if (!bot) throw new Error(`没有可用的 ${platform} 机器人`);
      if (channel.startsWith("private:")) await bot.sendPrivateMessage(channel.slice(8), text);
      else await bot.sendMessage(channel, text);
      return true;
    } catch (error) {
      this.logger?.warn(`PRiSM announcement to ${target} failed`, error);
      return false;
    }
  }

  /** The shop's news, said where the platform says. */
  private async announce(say: SayFrame): Promise<boolean> {
    if (!say.to) return false;
    return this.sendTo(say.to, await this.render(say.message));
  }

  /**
   * The platform's message as this chat says it: each player by the name the
   * chat knows them by on `provider`, or else on the first platform they are on.
   */
  private async render(message: BotMessage, provider?: string): Promise<string> {
    const parts: string[] = [];
    for (const segment of message) {
      const player = segment?.player;
      if (player && typeof player.playerId === "string") parts.push(await this.playerName(player, provider));
      else if (typeof segment?.text === "string") parts.push(segment.text);
      else if (typeof segment?.image === "string") parts.push(h.image(segment.image).toString());
    }
    return parts.join("");
  }

  private async playerName(player: MessagePlayer, provider?: string): Promise<string> {
    const identities = Array.isArray(player.identities) ? player.identities : [];
    const identity = identities.find((candidate) => candidate.provider === provider) ?? identities[0];
    // What this chat's platform calls them, as the platform keeps it for each identity.
    const own = identities.find((candidate) => candidate.provider === provider && candidate.name);
    if (own?.name) return own.name;
    if (identity && this.options.resolveDisplayName) {
      try {
        const name = await this.options.resolveDisplayName(identity.subject, identity.provider);
        if (name) return name;
      } catch {
        // The platform's name will do.
      }
    }
    return player.displayName || identity?.subject || player.playerId || "未知玩家";
  }

  /* ------------------------- the bot's own commands ------------------------ */

  async versions(): Promise<string> {
    let backend = "不可用";
    try {
      const reply = await this.socket.request({ method: "GET", path: "version" });
      if (reply.status < 400) {
        const record = data(reply.body) ?? {};
        // The platform has no release number: it says which Worker answers and the commit it runs.
        const worker = String(record.worker ?? "").trim() || "unknown";
        const revision = String(record.revision ?? "").trim().slice(0, 12);
        backend = revision ? `${worker} (${revision})` : worker;
      }
    } catch {
      // The Bot version remains useful when the backend is offline or too old.
    }
    return ["PRiSM 版本信息", `Bot：${version}`, `后端：${backend}`].join("\n");
  }

  /**
   * The wallet query over plain HTTP. The first request usually has to open a
   * connection (DNS, TCP, TLS), so it is reported apart from the reused ones.
   */
  async benchmarkApi(context: KoishiActionContext, rawCount: unknown): Promise<string> {
    const count = benchmarkCount(rawCount);
    if (count === null) return "次数须为 1 到 10 的整数。";
    const from = await this.sender(context);
    if (!from) return "无法获取发送人的平台身份";
    try {
      const timings: Timing[] = [];
      for (let index = 0; index < count; index++) timings.push(await this.walletOverHttp(from));
      const [first, ...rest] = timings;
      return [
        `📡 API 测速（HTTP，钱包查询 ${count} 次）`,
        `首次：${Math.round(first!.ms)} ms（含建立连接）`,
        ...(rest.length ? [`之后：${spread(rest.map((timing) => timing.ms))}`] : []),
        ...serverLine(timings),
        ...(first!.colo ? [`节点：${first!.colo}`] : []),
      ].join("\n");
    } catch (error) {
      return benchmarkFailure(error);
    }
  }

  /** Heartbeats (the network alone) and the same wallet query over the platform connection. */
  async benchmarkWs(context: KoishiActionContext, rawCount: unknown): Promise<string> {
    const count = benchmarkCount(rawCount);
    if (count === null) return "次数须为 1 到 10 的整数。";
    const from = await this.sender(context);
    if (!from) return "无法获取发送人的平台身份";
    try {
      const pings: number[] = [];
      for (let index = 0; index < count; index++) pings.push(await this.socket.ping());
      const timings: Timing[] = [];
      for (let index = 0; index < count; index++) {
        const startedAt = performance.now();
        const reply = await this.socket.request({ method: "POST", path: "integration/players/by-identity/wallet", body: walletBody(from) });
        if (reply.status >= 400) throw replyError(reply.status, reply.body);
        timings.push({ ms: performance.now() - startedAt, serverMs: reply.serverMs ?? null });
      }
      return [
        `📡 WS 测速（${count} 次）`,
        `心跳：${spread(pings)}`,
        `钱包查询：${spread(timings.map((timing) => timing.ms))}`,
        ...serverLine(timings),
      ].join("\n");
    } catch (error) {
      return benchmarkFailure(error);
    }
  }

  /** The same wallet query as a plain HTTP request, the way the Bot used to call, timed. */
  private async walletOverHttp(from: ChatIdentity): Promise<Timing> {
    const code = this.shopCode ?? (this.shopCode = await this.readShopCode());
    const url = `${this.options.baseUrl!.trim().replace(/\/+$/, "")}/api/v1/shops/${encodeURIComponent(code)}/integration/players/by-identity/wallet`;
    const startedAt = performance.now();
    const response = await this.post(url, { authorization: `Bearer ${this.options.integrationToken}`, "content-type": "application/json" }, walletBody(from));
    const ms = performance.now() - startedAt;
    if (response.status >= 400) throw replyError(response.status, response.data);
    const server = Number.parseFloat(response.headers.get("x-response-time") ?? "");
    return { ms, serverMs: Number.isFinite(server) ? server : null, colo: response.headers.get("cf-ray")?.split("-").pop() ?? null };
  }

  /** The shop this credential belongs to, as the platform names it. */
  private async readShopCode(): Promise<string> {
    const reply = await this.socket.request({ method: "GET", path: "integration/bot" });
    if (reply.status >= 400) throw replyError(reply.status, reply.body);
    const code = String(data(reply.body)?.shop?.code ?? "").trim();
    if (!code) throw new PrismBotClientError("店铺尚未读取", "SHOP_UNKNOWN", 0, {});
    return code;
  }
}

function walletBody(from: ChatIdentity) {
  return { identity: { provider: from.provider, subject: from.subject } };
}

function benchmarkCount(raw: unknown): number | null {
  const count = raw == null || raw === "" ? 5 : Number(raw);
  return Number.isInteger(count) && count >= 1 && count <= 10 ? count : null;
}

function benchmarkFailure(error: unknown): string {
  if (error instanceof PrismBotClientError && error.status === 0) return error.code === "API_TIMEOUT" ? TIMED_OUT : UNREACHABLE;
  return "测速失败，请稍后再试。";
}

function spread(samples: number[]): string {
  const average = samples.reduce((sum, sample) => sum + sample, 0) / samples.length;
  return `最小 ${Math.round(Math.min(...samples))} / 平均 ${Math.round(average)} / 最大 ${Math.round(Math.max(...samples))} ms`;
}

function serverLine(timings: Timing[]): string[] {
  const known = timings.map((timing) => timing.serverMs).filter((value): value is number => value !== null);
  if (!known.length) return [];
  return [`服务端处理：平均 ${Math.round(known.reduce((sum, value) => sum + value, 0) / known.length)} ms`];
}

export default {
  name,
  Config,
  ConfigSchema: Config,
  apply,
};

/** Every item of a Koishi paged list, page after page; a page that fails ends the list. */
async function* pages<T>(read: (next?: string) => Promise<{ data: T[]; next?: string }>): AsyncGenerator<T> {
  let next: string | undefined;
  for (let page = 0; page < 1000; page++) {
    let result: { data: T[]; next?: string };
    try {
      result = await read(next);
    } catch {
      return;
    }
    yield* result.data ?? [];
    if (!result.next || result.next === next) return;
    next = result.next;
  }
}
