import { lstatSync, unlinkSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Server } from "node:http";
import { createApiServer } from "./api/server.js";
import { healthStatus, type HealthReport, type Liveness } from "./api/health.js";
import { ChatDirectory } from "./chats/directory.js";
import { mediaSenderKnown } from "./contacts/identity.js";
import { ContactStore } from "./contacts/store.js";
import { ContactSync } from "./contacts/sync.js";
import { resolveChat, type ChatResolution } from "./chats/resolve.js";
import type { Clock } from "./clock.js";
import { systemClock } from "./clock.js";
import {
  assertSecretsMode,
  isLoopbackHost,
  loadConfig,
  loadSecrets,
  resolveApiToken,
  runtimePaths,
  type AppConfig,
} from "./config/load.js";
import { createBridgeLogger } from "./log.js";
import { inboundDownloadTimeoutMs, maxInboundBytes } from "./config/load.js";
import { InboundRetrieval, type RetrievedMedia } from "./media/inbound.js";
import { deriveChatDir, deriveLegacyName, deriveV2Name } from "./media/inbound-files.js";
import { inspectInboundMedia, type InspectableMessage } from "./sessions/inbound-media-inspect.js";
import { InboundMediaStore } from "./sessions/inbound-media-store.js";
import {
  DEFAULT_MAX_OUTBOUND_BYTES,
  reservedUploads,
  sweepOutboundMedia,
} from "./media/outbound.js";
import { Outbox, type EnqueueResult } from "./outbox/outbox.js";
import type { OutboxMediaMeta } from "./storage/db.js";
import { InboundPipeline } from "./pipeline.js";
import { deleteQrPng, QR_WINDOW_MS, QrWindow, type AccountNotice } from "./sessions/qr.js";
import { SocketTraffic } from "./sessions/socket-traffic.js";
import type {
  ConnectionState,
  InboundMessage,
  Unsubscribe,
  WhatsAppClient,
} from "./sessions/client.js";
import { HebcalCalendar } from "./shabbat/hebcal.js";
import { BridgeDb, type OutboxRow, type PollRow, type StoredMessage } from "./storage/db.js";
import { PollStore } from "./polls/store.js";
import type { AdapterMessage } from "./sessions/baileys.js";
import { deleteExpiredMedia } from "./storage/retention.js";
import { WebhookDispatcher, type WebhookPost } from "./webhook/dispatcher.js";

export interface BridgeHandle {
  server: Server;
  close(): Promise<void>;
}

/**
 * One local bridge: WhatsApp client, storage, routing, Shabbat, outbox, and the localhost API.
 * The client is injected so tests use the in-memory fake and CI never dials WhatsApp.
 */
/** First liveness probe is one interval after connect, then every interval. The injected clock drives both. */
export const LIVENESS_PROBE_INTERVAL_MS = 60_000;
/** An unanswered probe counts as a miss after this long. */
export const LIVENESS_PROBE_TIMEOUT_MS = 15_000;
/** Two consecutive misses exit the process. One miss is `degraded` and stays up. */
export const LIVENESS_MISSES = 2;
/** A decoded frame newer than this keeps the socket fresh enough to send. */
export const FRESH_SOCKET_MS = 15_000;

export class Bridge {
  readonly qrPath: string;
  private readonly startedAt: number;
  private quietArmed = false;
  private nameAttempt = 0;
  private namesSettled = false;
  private namesInFlight: Promise<void> | undefined;
  private cancelNameRetry: (() => void) | undefined;
  private readonly unsubscribers: Unsubscribe[] = [];
  private previousState: ConnectionState = "disconnected";
  private liveness: Liveness = "ok";
  private missedProbes = 0;
  /** Connections that closed before any probe on that socket was answered. */
  private unprobedDrops = 0;
  private probeOkThisSocket = false;
  private socketUp = false;
  private probeEpoch = 0;
  private lastIqFailureAt: string | null = null;
  private lastProbeOkAt: string | null = null;
  private readonly traffic = new SocketTraffic();
  private probeStopped = false;
  /** A probe call has not settled. The liveness timer and a send share it. */
  private probeBusy = false;
  /** Freshness does not start another probe until this instant after a rejection. */
  private suppressFreshProbeUntil = 0;
  private cancelProbeTimer: (() => void) | undefined;
  private cancelProbeTimeout: (() => void) | undefined;
  private readonly qr: QrWindow;
  private server: Server | undefined;

  private constructor(
    private readonly config: AppConfig,
    private readonly db: BridgeDb,
    private readonly directory: ChatDirectory,
    private readonly calendar: HebcalCalendar,
    private readonly dispatcher: WebhookDispatcher,
    private readonly pipeline: InboundPipeline,
    private readonly outbox: Outbox,
    private readonly client: WhatsAppClient,
    private readonly clock: Clock,
    private readonly dataDir: string,
    private readonly version: string,
    private readonly log: BridgeLog,
    private readonly apiToken: string,
    private readonly contacts: ContactSync,
    private readonly retrieval: InboundRetrieval,
  ) {
    this.startedAt = clock.now();
    this.qrPath = runtimePaths(dataDir, config.account.session_dir).qrPngPath;
    this.qr = new QrWindow(this.qrPath, QR_WINDOW_MS, (notice) => {
      this.dispatcher.deliver(config.routing.default, accountBody(config.account.name, notice));
    });
  }

  static async start(options: {
    dataDir: string;
    client: WhatsAppClient;
    clock?: Clock;
    fetchImpl?: typeof fetch;
    postImpl?: WebhookPost;
    version?: string;
    logger?: BridgeLog;
  }): Promise<Bridge> {
    const clock = options.clock ?? systemClock();
    const secretsPath = join(options.dataDir, "secrets.json");
    assertSecretsMode(secretsPath);
    const config = loadConfig(options.dataDir);
    if (!isLoopbackHost(config.api.host)) {
      throw new Error("The API host must be a loopback address");
    }
    const secrets = loadSecrets(options.dataDir);
    const apiToken = resolveApiToken(config, secrets);
    const db = await BridgeDb.open(options.dataDir);
    await backfillInboundMedia(db, options.dataDir, config);
    await cleanupInboundLeftovers(options.dataDir);
    const directory = await ChatDirectory.load(join(options.dataDir, "chat-directory.json"));
    const calendar = new HebcalCalendar({
      clock,
      cachePath: join(options.dataDir, config.shabbat.cache_path),
      calendarUrl: config.shabbat.source.calendar_url,
      geonameid: config.shabbat.source.geonameid,
      timeZone: config.timezone,
      startTime: config.shabbat.start_time,
      fallbackEnd: config.shabbat.fallback_end.time,
      fallbackWeekday: config.shabbat.fallback_end.weekday,
      israel: config.shabbat.source.israel,
      havdalah: config.shabbat.source.havdalah,
      fetchImpl: options.fetchImpl ?? fetch,
      enabled: config.shabbat.enabled,
    });
    await calendar.load();
    const dispatcher = new WebhookDispatcher(
      secrets,
      clock,
      options.postImpl ?? defaultPost,
      undefined,
      {
        rows: db.listWebhookHealth(),
        save: (row) => db.saveWebhookHealth(row),
      },
    );
    const log = await openLog(options.logger, join(options.dataDir, "logs"), clock.now());
    const contactStore = new ContactStore();
    const contacts = new ContactSync({
      account: config.account.name,
      db,
      store: contactStore,
      client: options.client,
      clock,
      log,
    });
    contacts.start();
    const pipeline = new InboundPipeline({
      db,
      directory,
      config,
      clock,
      dispatcher,
      calendar,
      client: options.client,
      senderKnown: (message) =>
        mediaSenderKnown({
          message,
          account: config.account.name,
          contacts,
          client: options.client,
        }),
    });
    const started: { bridge?: Bridge } = {};
    const outbox = new Outbox({
      db,
      clock,
      config,
      calendar,
      client: options.client,
      logger: log,
      freshMs: FRESH_SOCKET_MS,
      dataDir: options.dataDir,
      lastFrameAt: () => started.bridge?.frameAt(),
      ensureFresh: () => started.bridge?.ensureFresh(),
      onIqTimeout: () => {
        started.bridge?.rememberIqTimeout(new Date(clock.now()).toISOString());
      },
      onFailed: (row) => {
        void dispatcher.deliver(config.routing.default, {
          type: "outbox.failed",
          account: config.account.name,
          id: row.id,
          chat_id: row.chatId,
        });
      },
      onUnconfirmed: (row) => {
        void dispatcher.deliver(config.routing.default, {
          type: "outbox.unconfirmed",
          account: config.account.name,
          id: row.id,
          chat_id: row.chatId,
        });
      },
    });
    const retrieval = new InboundRetrieval({
      account: config.account.name,
      dataDir: options.dataDir,
      db,
      client: options.client,
      clock,
      retentionDays: config.media.retention_days,
      maxBytes: maxInboundBytes(config),
      timeoutMs: inboundDownloadTimeoutMs(config),
    });
    const bridge = new Bridge(
      config,
      db,
      directory,
      calendar,
      dispatcher,
      pipeline,
      outbox,
      options.client,
      clock,
      options.dataDir,
      options.version ?? "0.1.0",
      log,
      apiToken,
      contacts,
      retrieval,
    );
    started.bridge = bridge;
    bridge.bindClient();
    await bridge.sweepOutboundOrphans();
    bridge.server = createApiServer(bridge);
    await new Promise<void>((resolve) => {
      bridge.server?.listen(config.api.port, config.api.host, () => resolve());
    });
    await options.client.connect();
    await bridge.resolveNames();
    bridge.settleNames();
    bridge.pipeline.catchUp();
    bridge.outbox.resume();
    await bridge.sweepOutboundOrphans();
    bridge.armQuietEnd();
    bridge.armHebcal();
    log.info({ event: "listening", account: config.account.name, port: config.api.port });
    return bridge;
  }

  async close(): Promise<void> {
    this.probeStopped = true;
    this.cancelProbeTimer?.();
    this.cancelProbeTimeout?.();
    this.cancelProbeTimer = undefined;
    this.cancelProbeTimeout = undefined;
    this.clearNameRetry();
    this.contacts.close();
    this.retrieval.close();
    await this.client.inboundMedia?.flush?.();
    for (const stop of this.unsubscribers) stop();
    this.unsubscribers.length = 0;
    await this.client.disconnect();
    await new Promise<void>((resolve, reject) => {
      if (!this.server) {
        resolve();
        return;
      }
      this.server.closeAllConnections?.();
      this.server.close((error) => (error ? reject(error) : resolve()));
    });
    this.db.close();
  }

  baseUrl(): string {
    const address = this.server?.address();
    if (!address || typeof address === "string") throw new Error("The API is not listening");
    return `http://${address.address}:${address.port}`;
  }

  listenHost(): string {
    const address = this.server?.address();
    if (!address || typeof address === "string") return "";
    return address.address;
  }

  token(): string {
    return this.apiToken;
  }

  accountName(): string {
    return this.config.account.name;
  }

  clientState(): ConnectionState {
    return this.client.getState();
  }

  health(): HealthReport {
    const now = this.clock.now();
    const webhook = this.dispatcher.snapshot(now);
    const traffic = this.traffic.snapshot(now);
    return {
      state: this.client.getState(),
      liveness: this.liveness,
      last_iq_failure_at: this.lastIqFailureAt,
      last_inbound_at: this.db.lastInboundAt(this.config.account.name),
      last_outbound_at: this.db.lastOutboundAt(),
      outbox_pending:
        this.db.countOutbox("queued") +
        this.db.countOutbox("sending") +
        this.db.countOutbox("retrying"),
      held_shabbat: this.db.countOutbox("held_shabbat"),
      webhook_failures_24h: webhook.failures24h,
      last_webhook_ok_at: webhook.lastSuccessAt,
      hebcal_cache_age: this.calendar.cacheAgeMs(now),
      uptime: now - this.startedAt,
      version: this.version,
      socket_fresh: this.frameFresh(),
      socket_connected_at: traffic.socketConnectedAt,
      last_frame_at: traffic.lastFrameAt,
      frames_since_connect: traffic.framesSinceConnect,
      upserts_since_connect: traffic.upsertsSinceConnect,
      last_probe_ok_at: this.lastProbeOkAt,
    };
  }

  healthCode(): 200 | 503 {
    return healthStatus(this.health(), this.dispatcher.webhookFailingFor(this.clock.now()));
  }

  private rememberIqTimeout(at: string): void {
    this.lastIqFailureAt = at;
  }

  /** Epoch ms of the newest decoded frame on the open socket. */
  private frameAt(): number | undefined {
    return this.traffic.newestFrameMs();
  }

  private frameFresh(): boolean {
    const at = this.frameAt();
    if (at === undefined) return false;
    return this.clock.now() - at <= FRESH_SOCKET_MS;
  }

  /** One shared probe when a send is waiting and the newest frame is stale. */
  private ensureFresh(): void {
    if (this.frameFresh() || this.probeBusy) return;
    if (this.clock.now() < this.suppressFreshProbeUntil) return;
    this.beginProbe();
  }

  /** Arm the next probe. A connected event and each probe start call this. */
  private scheduleProbe(): void {
    if (this.probeStopped) return;
    this.cancelProbeTimer?.();
    this.cancelProbeTimer = this.clock.setTimer(() => {
      this.cancelProbeTimer = undefined;
      this.beginProbe();
    }, LIVENESS_PROBE_INTERVAL_MS);
  }

  /**
   * One probe. The timeout is armed only when the IQ is still pending after
   * `probe()` returns, so a probe that resolves immediately is not a miss
   * when the test clock jumps forward.
   */
  private beginProbe(): void {
    this.scheduleProbe();
    if (this.probeStopped || this.client.getState() !== "connected") return;
    if (this.probeBusy) return;
    this.probeBusy = true;
    const epoch = this.probeEpoch;
    let settled = false;
    let sync = true;
    const finishBusy = (): void => {
      if (epoch === this.probeEpoch) this.probeBusy = false;
    };
    const apply = (result: "ok" | "miss"): void => {
      if (settled || this.probeStopped || epoch !== this.probeEpoch) return;
      settled = true;
      this.cancelProbeTimeout?.();
      this.cancelProbeTimeout = undefined;
      if (result === "ok") this.noteProbeAnswered();
      this.finishProbe(result);
      finishBusy();
    };
    const ignoreRejection = (): void => {
      if (settled || this.probeStopped || epoch !== this.probeEpoch) return;
      settled = true;
      finishBusy();
      this.cancelProbeTimeout?.();
      this.cancelProbeTimeout = undefined;
      this.suppressFreshProbeUntil = this.clock.now() + FRESH_SOCKET_MS;
      this.log.warn?.({ event: "liveness_probe_rejected" });
    };
    let pending: Promise<void>;
    try {
      pending = this.client.probe();
    } catch {
      sync = false;
      ignoreRejection();
      return;
    }
    pending.then(
      () => {
        if (sync) {
          settled = true;
          if (epoch === this.probeEpoch) {
            this.noteProbeAnswered();
            this.finishProbe("ok");
          }
          finishBusy();
          return;
        }
        apply("ok");
      },
      () => {
        if (sync) {
          settled = true;
          finishBusy();
          if (epoch === this.probeEpoch) {
            this.suppressFreshProbeUntil = this.clock.now() + FRESH_SOCKET_MS;
            this.log.warn?.({ event: "liveness_probe_rejected" });
          }
          return;
        }
        ignoreRejection();
      },
    );
    sync = false;
    if (settled) return;
    this.cancelProbeTimeout = this.clock.setTimer(() => apply("miss"), LIVENESS_PROBE_TIMEOUT_MS);
  }

  /** An answered probe is a decoded frame. The outbox may leave its wait. */
  private noteProbeAnswered(): void {
    this.traffic.frame(this.clock.now());
    this.outbox.noteFrame();
  }

  private finishProbe(result: "ok" | "miss"): void {
    if (result === "ok") {
      this.missedProbes = 0;
      this.unprobedDrops = 0;
      this.probeOkThisSocket = true;
      this.liveness = "ok";
      this.lastProbeOkAt = new Date(this.clock.now()).toISOString();
      this.log.info({ event: "liveness_probe_ok" });
      return;
    }
    this.missedProbes += 1;
    if (this.missedProbes >= LIVENESS_MISSES) {
      this.exitDeaf("probe_timeout");
      return;
    }
    this.liveness = "degraded";
    this.log.info({ event: "liveness", liveness: "degraded", misses: this.missedProbes });
  }

  /** A socket closed before its probe could be answered. Two of those exit. */
  private noteUnprobedDrop(): void {
    this.unprobedDrops += 1;
    if (this.unprobedDrops >= LIVENESS_MISSES) {
      this.exitDeaf("closed_before_probe");
      return;
    }
    this.liveness = "degraded";
    this.log.info({
      event: "liveness",
      liveness: "degraded",
      reason: "closed_before_probe",
      drops: this.unprobedDrops,
    });
  }

  private bumpProbeEpoch(): void {
    this.probeEpoch += 1;
    // A close abandons the in-flight IQ. Leaving this set made every later
    // send skip the probe and wait for the next keepalive frame.
    this.probeBusy = false;
    this.cancelProbeTimeout?.();
    this.cancelProbeTimeout = undefined;
  }

  private exitDeaf(reason: string): void {
    if (this.probeStopped) return;
    this.liveness = "deaf";
    this.log.info({ event: "liveness_exit", reason });
    this.outbox.prepareForExit();
    process.exit(1);
  }

  listChats(query: string): { chatId: string; name: string | null }[] {
    return this.db.listChats(this.config.account.name, query);
  }

  /** Stored polls with their votes. The poll secret is never included. */
  listPolls(chatId?: string, since?: string): PollView[] {
    const account = this.config.account.name;
    return this.db.listPolls(account, chatId, since).map((poll) => this.pollView(poll));
  }

  /** One stored poll by id, optionally limited to one chat. */
  getPoll(pollId: string, chatId?: string): PollView | undefined {
    const account = this.config.account.name;
    const poll = chatId
      ? this.db.getPoll(account, chatId, pollId)
      : this.db.listPolls(account).find((item) => item.pollId === pollId);
    return poll ? this.pollView(poll) : undefined;
  }

  private pollView(poll: PollRow): PollView {
    const votes = this.db.listPollVotes(poll.account, poll.chatId, poll.pollId);
    const tally: Record<string, number> = {};
    for (const option of poll.options) tally[option] = 0;
    const view: PollVoteView[] = votes.map((vote) => {
      const item: PollVoteView = {
        voter: vote.voterJid,
        voted_at: vote.votedAt,
        decrypted: vote.decrypted,
      };
      if (vote.voterAlt) item.voter_alt = vote.voterAlt;
      if (vote.voterPhone) item.phone = vote.voterPhone;
      if (vote.voterName) item.name = vote.voterName;
      if (vote.decrypted) {
        item.choices = vote.selectedOptions ?? [];
        for (const choice of item.choices) tally[choice] = (tally[choice] ?? 0) + 1;
      }
      return item;
    });
    const result: PollView = {
      chat_id: poll.chatId,
      poll_id: poll.pollId,
      created_at: poll.createdAt,
      from_me: poll.fromMe,
      options: poll.options,
      votes: view,
      tally,
    };
    const chatName = this.directory.nameOf(poll.chatId);
    if (chatName) result.chat_name = chatName;
    if (poll.name !== undefined) result.question = poll.name;
    if (poll.selectableCount !== undefined) result.selectable_count = poll.selectableCount;
    if (poll.creatorJid) result.creator = poll.creatorJid;
    return result;
  }

  resolve(input: string): ChatResolution {
    return resolveChat(input, this.config, this.directory);
  }

  history(query: {
    chatId: string;
    limit: number;
    before?: string;
    since?: string;
  }): StoredMessage[] {
    return this.db
      .listMessages({ account: this.config.account.name, ...query })
      .map((message) => stripAlternateId(message));
  }

  enqueue(input: {
    chatId: string;
    text?: string;
    replyTo?: string;
    mentions?: string[];
    mediaPath?: string;
    mediaJson?: OutboxMediaMeta;
    noHold?: boolean;
    id?: string;
  }): EnqueueResult {
    return this.outbox.enqueue(input);
  }

  dataDirectory(): string {
    return this.dataDir;
  }

  maxOutboundBytes(): number {
    return this.config.media.max_outbound_bytes ?? DEFAULT_MAX_OUTBOUND_BYTES;
  }

  reserveOutboxId(): string {
    return this.outbox.reserveId();
  }

  releaseOutboxId(id: string): void {
    this.outbox.releaseId(id);
  }

  listOutbox(status?: string): OutboxRow[] {
    return this.outbox.list(status);
  }

  cancelOutbox(id: string): boolean {
    return this.outbox.cancel(id);
  }

  async markRead(chatId: string, upToId: string): Promise<"ok" | "shabbat"> {
    if (this.calendar.stateAt(this.clock.now()).active) return "shabbat";
    await this.client.markRead({ chatId, messageIds: [upToId] });
    return "ok";
  }

  async pairingCode(): Promise<string> {
    return this.client.requestPairingCode(this.config.account.phone);
  }

  async retrieveMedia(input: {
    chatId: string;
    id: string;
    allowViewOnce: boolean;
    signal?: AbortSignal;
  }): Promise<RetrievedMedia> {
    return this.retrieval.retrieve(input);
  }

  releaseMedia(chatId: string, id: string): void {
    this.retrieval.releaseHold(chatId, id);
  }

  async downloadMedia(chatId: string, messageId: string): Promise<string> {
    const retrieved = await this.retrieval.retrieve({
      chatId,
      id: messageId,
      allowViewOnce: false,
    });
    const path = retrieved.path;
    await retrieved.handle.close();
    retrieved.releaseHold();
    if (!path) throw new Error("media unavailable");
    return path;
  }

  qrStatus(): { status: ConnectionState; qr_png_path: string | null; expires_at: string | null } {
    return {
      status: this.client.getState(),
      qr_png_path: this.client.getState() === "needs_relink" ? this.qrPath : null,
      expires_at: this.qrExpiry,
    };
  }

  async relink(): Promise<void> {
    this.contacts.invalidateAndClear();
    this.retrieval.abortAll();
    this.client.inboundMedia?.blockWrites?.();
    await this.client.inboundMedia?.flush?.();
    this.client.inboundMedia?.clearMemory?.();
    const authDir = runtimePaths(this.dataDir, this.config.account.session_dir).authDir;
    await rm(authDir, { recursive: true, force: true });
    await rm(authDir, { recursive: true, force: true });
    this.client.inboundMedia?.allowWrites?.();
    this.retrieval.resume();
    await deleteQrPng(this.qrPath);
    this.qr.reset();
    this.qrExpiry = null;
    const client = this.client as WhatsAppClient & { relink?: () => Promise<void> };
    if (typeof client.relink === "function") {
      await client.relink();
      return;
    }
    await this.client.connect();
  }

  async sweepMedia(): Promise<void> {
    const run = this.sweepTail.then(() => this.sweepMediaOnce());
    this.sweepTail = run.catch(() => undefined);
    await run;
  }

  private async sweepMediaOnce(): Promise<void> {
    await this.sweepOutboundOrphans();
    const mediaDir = join(this.dataDir, "media");
    const cutoff = this.clock.now() - this.config.media.retention_days * 24 * 60 * 60 * 1000;
    for (const row of this.db.listMediaMessages(this.config.account.name)) {
      if (this.retrieval.reserved(row.chatId, row.id)) continue;
      const ts = Date.parse(row.timestamp);
      const expired = Number.isNaN(ts) || ts < cutoff;
      const names = [deriveV2Name(this.config.account.name, row.chatId, row.id)];
      try {
        names.push(deriveLegacyName(row.id, row.media?.filename));
      } catch {
        // Unsafe legacy ids are skipped.
      }
      let chatDir: string;
      try {
        chatDir = deriveChatDir(row.chatId);
      } catch {
        continue;
      }
      for (const name of names) {
        const file = join(mediaDir, chatDir, name);
        if (this.retrieval.reserved(row.chatId, row.id)) break;
        try {
          const info = lstatSync(file);
          if (info.isSymbolicLink() || !info.isFile()) continue;
          if (expired || info.mtimeMs < cutoff) unlinkSync(file);
        } catch {
          // Missing derived files are not an error.
        }
      }
      if (expired && !this.retrieval.reserved(row.chatId, row.id)) {
        this.db.clearMediaDownload(this.config.account.name, row.chatId, row.id);
        await this.client.inboundMedia?.deleteProto?.(row.chatId, row.id);
      } else if (!expired) {
        const v2 = join(mediaDir, chatDir, names[0] ?? "");
        try {
          lstatSync(v2);
        } catch {
          if (row.media?.downloaded) {
            this.db.clearMediaDownload(this.config.account.name, row.chatId, row.id);
          }
        }
      }
    }
    await deleteExpiredMedia(mediaDir, this.clock.now(), this.config.media.retention_days, (file) =>
      this.keepInboundFile(file),
    );
    await cleanupInboundLeftovers(this.dataDir, (file) => this.keepInboundFile(file));
  }

  private keepInboundFile(file: string): boolean {
    for (const row of this.db.listMediaMessages(this.config.account.name)) {
      if (!this.retrieval.reserved(row.chatId, row.id)) continue;
      try {
        const chatDir = deriveChatDir(row.chatId);
        if (file.includes(`${chatDir}/`) || file.includes(`${chatDir}\\`)) return true;
      } catch {
        continue;
      }
    }
    return false;
  }

  private async sweepOutboundOrphans(): Promise<void> {
    try {
      await sweepOutboundMedia(this.dataDir, (id) => this.keepOutboundId(id));
    } catch {
      this.log.warn?.({ event: "outbound_sweep_failed", reason: "sweep failed" });
    }
  }

  /** Live reservation or a non-terminal outbox row. Rechecked immediately before each delete. */
  private keepOutboundId(id: string): boolean {
    if (reservedUploads().has(id) || this.outbox.reserved().has(id)) return true;
    const row = this.db.getOutbox(id);
    return (
      row?.status === "queued" ||
      row?.status === "held_shabbat" ||
      row?.status === "sending" ||
      row?.status === "retrying"
    );
  }

  private sweepTail: Promise<void> = Promise.resolve();
  private qrExpiry: string | null = null;

  private bindClient(): void {
    const pollSource = this.client as WhatsAppClient & {
      onPollMessage?: (listener: (raw: AdapterMessage) => void) => () => void;
    };
    if (typeof pollSource.onPollMessage === "function") {
      const polls = new PollStore({
        db: this.db,
        account: this.config.account.name,
        selfIds: () => this.client.accountJids(),
        pnForLid: (lid) => {
          const read = this.client.readLidMapping;
          if (!read) return undefined;
          const user = lid.split("@")[0]?.split(":")[0] ?? "";
          if (!/^\d+$/.test(user)) return undefined;
          const mapped = read.call(this.client, user + "_reverse");
          return mapped.status === "ok" ? mapped.value + "@s.whatsapp.net" : undefined;
        },
      });
      const subscribe = pollSource.onPollMessage.bind(pollSource);
      this.unsubscribers.push(
        subscribe((raw) => {
          try {
            const recorded = polls.handle(raw);
            if (recorded)
              this.log.info({ event: "poll", kind: recorded, messageId: raw.key?.id ?? "" });
          } catch {
            this.log.info({ event: "poll_failed", messageId: raw.key?.id ?? "" });
          }
        }),
      );
    }
    this.unsubscribers.push(
      this.client.on("message", (message) => {
        void this.onMessage(message);
      }),
    );
    this.unsubscribers.push(
      this.client.on("qr", (event) => {
        void this.onQr(event.qr);
      }),
    );
    this.unsubscribers.push(
      this.client.on("frame", () => {
        this.traffic.frame(this.clock.now());
        this.outbox.noteFrame();
      }),
    );
    this.unsubscribers.push(
      this.client.on("upsert", (upsert) => {
        this.traffic.upsert(upsert.type);
      }),
    );
    this.unsubscribers.push(
      this.client.on("connection", (update) => {
        const previous = this.previousState;
        // A 515 restart reports `connecting` while the login socket opens.
        // That hop still belongs to the link that was `needs_relink`.
        if (update.state !== "connecting") this.previousState = update.state;
        this.log.info({ event: "connection", state: update.state, reason: update.reason ?? null });
        this.contacts.onConnection(update);
        if (update.state === "connected") {
          this.traffic.open(this.clock.now());
          this.nameAttempt = 0;
          this.socketUp = true;
          this.probeOkThisSocket = false;
          this.bumpProbeEpoch();
          this.scheduleProbe();
          void this.resolveNames();
        } else {
          this.traffic.clear();
          this.clearNameRetry();
          const leftSocket = this.socketUp;
          this.socketUp = false;
          this.cancelProbeTimer?.();
          this.cancelProbeTimer = undefined;
          this.bumpProbeEpoch();
          if (
            leftSocket &&
            !this.probeStopped &&
            !this.probeOkThisSocket &&
            update.state !== "needs_relink"
          ) {
            this.noteUnprobedDrop();
          }
        }
        if (update.state === "connected" && previous === "needs_relink") {
          void deleteQrPng(this.qrPath);
          this.qr.stop();
          this.dispatcher.deliver(this.config.routing.default, {
            type: "account.connected",
            account: this.config.account.name,
          });
        }
        if (update.state === "needs_relink" && update.reason === "logged_out") {
          this.dispatcher.deliver(this.config.routing.default, {
            type: "account.logged_out",
            account: this.config.account.name,
          });
        }
      }),
    );
  }

  private async onMessage(inbound: InboundMessage): Promise<void> {
    let mediaPath: string | undefined;
    if (
      inbound.media &&
      this.shouldAutoDownload(inbound.chatId) &&
      this.allowAutoDownload(inbound)
    ) {
      try {
        const retrieved = await this.retrieval.retrieve({
          chatId: inbound.chatId,
          id: inbound.id,
          allowViewOnce: false,
          inbound: {
            account: this.config.account.name,
            chatId: inbound.chatId,
            id: inbound.id,
            timestamp: inbound.timestamp,
            fromMe: inbound.fromMe,
            kind: inbound.kind,
            sender: inbound.sender,
            media: { ...inbound.media, downloaded: false },
            wakes: false,
            held: false,
            delivered: false,
          },
        });
        mediaPath = retrieved.path;
        await retrieved.handle.close();
        retrieved.releaseHold();
      } catch {
        mediaPath = undefined;
      }
    }
    this.pipeline.handle(inbound, mediaPath);
    this.log.info({
      event: "inbound",
      messageId: inbound.id,
      kind: inbound.kind,
    });
    this.armQuietEnd();
  }

  private async onQr(qr: string): Promise<void> {
    const decision = this.qr.begin(this.clock.now());
    if (!decision) return;
    this.qrExpiry = decision.expiresAt;
    await this.qr.publish(qr, decision.expiresAt);
    this.log.info({ event: "qr_ready", path: this.qrPath });
  }

  private shouldAutoDownload(chatId: string): boolean {
    const name = this.directory.nameOf(chatId);
    return this.config.media.auto_download.some((entry) => entry === chatId || entry === name);
  }

  private allowAutoDownload(inbound: InboundMessage): boolean {
    if (!inbound.media || inbound.fromMe) return false;
    if (inbound.media.viewOnce !== false || inbound.media.uninspectable === true) return false;
    return mediaSenderKnown({
      message: {
        account: this.config.account.name,
        chatId: inbound.chatId,
        id: inbound.id,
        timestamp: inbound.timestamp,
        fromMe: inbound.fromMe,
        kind: inbound.kind,
        sender: inbound.sender,
        media: inbound.media,
        wakes: false,
        held: false,
        delivered: false,
      },
      account: this.config.account.name,
      contacts: this.contacts,
      client: this.client,
    });
  }

  private clearNameRetry(): void {
    this.cancelNameRetry?.();
    this.cancelNameRetry = undefined;
  }

  /**
   * Group subjects are only available once the socket is open, and the first
   * fetch can still be empty. Each transition to connected starts again.
   * One lookup runs at a time. When it settles, or the retries run out, group
   * wakes that were waiting are routed from the directory.
   */
  private resolveNames(): Promise<void> {
    if (this.client.getState() !== "connected") return Promise.resolve();
    if (this.namesInFlight) return this.namesInFlight;
    const run = this.resolveNamesOnce().finally(() => {
      if (this.namesInFlight === run) this.namesInFlight = undefined;
    });
    this.namesInFlight = run;
    return run;
  }

  private async resolveNamesOnce(): Promise<void> {
    this.clearNameRetry();
    if (this.client.getState() !== "connected") return;
    let chats: readonly { id: string; name: string }[];
    try {
      chats = await this.client.listChats();
    } catch {
      chats = [];
    }
    if (this.client.getState() !== "connected") {
      this.finishNames();
      return;
    }
    if (chats.length === 0) {
      if (!this.scheduleNameRetry()) this.finishNames();
      return;
    }
    this.nameAttempt = 0;
    for (const chat of chats) {
      this.directory.remember(chat.id, chat.name);
      this.db.upsertChat(this.config.account.name, chat.id, chat.name);
    }
    try {
      await this.directory.save();
    } catch {
      // The in-memory directory is enough to route. The next lookup can save.
    }
    this.finishNames();
  }

  /**
   * Stop waiting when this process will not open a socket.
   * `connecting` and `needs_relink` still get a lookup when the socket opens.
   */
  private settleNames(): void {
    if (this.namesSettled) return;
    const state = this.client.getState();
    if (state === "connecting" || state === "needs_relink") return;
    if (state === "connected" && this.cancelNameRetry) return;
    this.finishNames();
  }

  private finishNames(): void {
    if (this.namesSettled) return;
    this.namesSettled = true;
    this.pipeline.noteNamesReady();
    this.pipeline.catchUp();
  }

  private scheduleNameRetry(): boolean {
    const delays = [1_000, 2_000, 4_000, 8_000, 16_000, 32_000];
    const delay = delays[this.nameAttempt];
    if (delay === undefined) return false;
    this.nameAttempt += 1;
    this.cancelNameRetry = this.clock.setTimer(() => {
      this.cancelNameRetry = undefined;
      void this.resolveNames();
    }, delay);
    return true;
  }

  private armHebcal(): void {
    const threeHours = 3 * 60 * 60 * 1000;
    this.clock.setTimer(() => {
      void this.calendar.maybeRefresh();
      this.armHebcal();
    }, threeHours);
  }

  private armQuietEnd(): void {
    if (this.quietArmed) return;
    const state = this.calendar.stateAt(this.clock.now());
    if (!state.active || !state.endsAt) return;
    this.quietArmed = true;
    const delay = Math.max(0, Date.parse(state.endsAt) - this.clock.now());
    this.clock.setTimer(() => {
      this.quietArmed = false;
      this.pipeline.releaseHeld();
      this.log.info({ event: "shabbat_end" });
    }, delay);
  }
}

interface BridgeLog {
  info: (obj: Record<string, unknown>) => void;
  warn?: (obj: Record<string, unknown>) => void;
}

async function openLog(
  given: BridgeLog | undefined,
  logDir: string,
  nowMs: number,
): Promise<BridgeLog> {
  if (given) {
    return {
      info: (obj) => given.info(obj),
      warn: (obj) => given.warn?.(obj),
    };
  }
  const fileLogger = await createBridgeLogger(logDir, nowMs);
  return {
    info: (obj) => {
      fileLogger.info(obj);
    },
    warn: (obj) => {
      fileLogger.warn(obj);
    },
  };
}

async function cleanupInboundLeftovers(
  dataDir: string,
  keep?: (file: string) => boolean,
): Promise<void> {
  const mediaDir = join(dataDir, "media");
  await walkMedia(mediaDir, mediaDir, async (file, name) => {
    if (keep?.(file)) return;
    if (name.startsWith(".wab-inbound-") && name.endsWith(".part")) {
      try {
        unlinkSync(file);
      } catch {
        // Already gone.
      }
    }
  });
}

async function walkMedia(
  mediaDir: string,
  directory: string,
  visit: (file: string, name: string) => Promise<void>,
): Promise<void> {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (directory === mediaDir && entry.name === "outbound") continue;
    if (entry.isSymbolicLink()) continue;
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await walkMedia(mediaDir, path, visit);
    else if (entry.isFile()) await visit(path, entry.name);
  }
}

async function backfillInboundMedia(
  db: BridgeDb,
  dataDir: string,
  config: AppConfig,
): Promise<void> {
  const authDir = runtimePaths(dataDir, config.account.session_dir).authDir;
  const store = new InboundMediaStore(authDir);
  for (const row of db.listMediaMessages(config.account.name)) {
    if (!row.media) continue;
    let stored;
    try {
      stored = await store.read(row.chatId, row.id);
    } catch {
      continue;
    }
    if (!stored) continue;
    const inspection = inspectInboundMedia(stored.proto as InspectableMessage);
    const patch: Partial<NonNullable<StoredMessage["media"]>> = {};
    if (inspection.viewOnce) patch.viewOnce = true;
    else if (row.media.viewOnce === undefined && !inspection.overflow) patch.viewOnce = false;
    if (row.media.voice === undefined) patch.voice = inspection.voice;
    if (inspection.withheld) patch.withheld = true;
    if (inspection.overflow) patch.uninspectable = true;
    if (Object.keys(patch).length > 0) {
      db.mergeMedia(config.account.name, row.chatId, row.id, patch);
    }
  }
}

function stripAlternateId(message: StoredMessage): StoredMessage {
  if (!message.sender?.alternateId) return message;
  const sender = { ...message.sender };
  delete sender.alternateId;
  return { ...message, sender };
}

function accountBody(account: string, notice: AccountNotice): Record<string, unknown> {
  if (notice.type === "account.qr_ready") {
    return { type: notice.type, account, qr_png_path: notice.qrPngPath };
  }
  return { type: notice.type, account };
}

const defaultPost: WebhookPost = async (url, headers, body) => {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  return { status: response.status };
};

export interface PollVoteView {
  voter: string;
  voter_alt?: string;
  phone?: string;
  name?: string;
  voted_at: string;
  decrypted: boolean;
  /** Option names. An empty list means the voter removed the vote. */
  choices?: string[];
}

export interface PollView {
  chat_id: string;
  chat_name?: string;
  poll_id: string;
  question?: string;
  options: string[];
  selectable_count?: number;
  created_at: string;
  from_me: boolean;
  creator?: string;
  votes: PollVoteView[];
  tally: Record<string, number>;
}
