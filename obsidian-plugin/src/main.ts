import { Plugin, FileSystemAdapter, Notice } from 'obsidian';
import * as http from 'http';
import * as fs from 'fs/promises';
import * as path from 'path';
import { RelayManager } from './relayManager';
import { WeChatBridgeSettingTab } from './settingsTab';
import { EMBEDDED_RELAY_PY, EMBEDDED_STRINGS_JSON } from './embeddedAssets';
import { AckQueue } from './ackQueue';
import { damerauLevenshtein, extractCommandWords } from './textUtils';
import { ConversationMetaStore } from './conversationMeta';
import { ScheduleManager } from './scheduleManager';
import {
  ToolbarOption,
  getToolbar,
  refreshToolbar,
  pickOption,
  modelOptions,
  reasoningState,
  setReasoning,
  permissionOptions,
  modeSelector,
  serviceTierToggle,
} from './claudianToolbar';

type ToolbarCommand = 'model' | 'effort' | 'permission' | 'mode' | 'fast';
import {
  ALL_PROVIDER_IDS,
  ProviderId,
  IncomingImage,
  PendingFileItem,
  ScheduledSend,
  BridgeData,
  DEFAULT_DATA,
  Lang,
} from './bridgeTypes';
import {
  ContentBlock,
  ClaudianChatMessage,
  ClaudianSlashCommand,
  ClaudianImageAttachment,
  ClaudianTab,
  ClaudianTabManager,
  ClaudianView,
  ClaudianPluginInstance,
  ClaudianSessionInteractions,
  ParsedQuestion,
  ApprovalDecision,
  WeChatPatchedInputController,
  PendingInteractive,
  ConversationMeta,
  conversationSortKey,
} from './claudianTypes';

/**
 * WeChat Bridge
 *
 * Local-only HTTP server that drives the installed Claudian plugin
 * (id: "realclaudian") the same way its own UI does:
 *   - chat text                -> InputController.sendMessage({ content }) on a dedicated tab
 *   - /model X /effort X /permission X -> plugin.mutateSettings() + UI refresh
 *   - /ls                      -> list known conversations (from .claudian/sessions/*.meta.json, incl. sessions/devices/<id>/*.meta.json)
 *   - /goto N                  -> point the bridge's tab at conversation #N from the last /ls
 *   - /new                     -> detach from the current conversation; next message starts a fresh one
 *   - /commands                -> list Claude's own slash commands (TabManager.getSdkCommands)
 *   - anything else starting with "/" that isn't one of the above is passed through
 *     as a normal chat message, so Claude's own slash commands (/compact, vault
 *     commands under .claude/commands, skills, etc.) already work by just typing
 *     them; /commands only exists to make them discoverable from WeChat, where
 *     there is no "/" autocomplete dropdown to look at.
 *
 * All bridge-authored text (help, list, confirmations, errors) is bilingual and
 * picked at request time from Claudian's own `locale` setting, so switching
 * Claudian's UI language switches this bridge's replies too.
 *
 * This plugin never talks to WeChat directly. An external relay process
 * (handling the WeChat ClawBot ilink protocol) POSTs plain text here and
 * reads back a reply as JSON.
 */

const PREFERRED_PORT = 39217;
const MAX_PORT_ATTEMPTS = 20; // preferred port + up to 19 fallbacks if it's taken
const CLAUDIAN_PLUGIN_ID = 'realclaudian';
const VIEW_TYPE_CLAUDIAN = 'claudian-view';

// ---- i18n ----
// `Lang` itself now lives in bridgeTypes.ts (shared with scheduleManager.ts).

// All bilingual user-facing text lives in strings.json (next to main.js in
// the plugin folder), not here - see loadStrings() below for why, and the
// file itself for the {0}/{1}/... placeholder convention `t()` substitutes.
interface StringsData {
  help: { zh: string[]; en: string[] };
  [key: string]: { zh: string; en: string } | { zh: string[]; en: string[] };
}

const STRINGS_FILE_NAME = 'strings.json';

const LISTEN_POLL_INTERVAL_MS = 3000;
/** /ls defaults to the most recent conversations only; /ls all shows everything. */
const LIST_DEFAULT_LIMIT = 10;
/** How often an in-flight bridge-driven send is checked for newly-settled text chunks while /progressive is on. */
const PROGRESSIVE_POLL_INTERVAL_MS = 1200;
/** Same cap style as relay.py's own _IMAGE_MAX_BYTES for inbound images - just checked here instead, before a file is even queued, so a huge file fails fast with a clear reason instead of relay.py silently choking on the CDN upload later. */
const FILE_SEND_MAX_BYTES = 20 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'avi', 'mkv', 'webm']);
/** Wikilink / embed syntax Claudian's own reply renderer turns into clickable
 * "jump to this file" links (reverse-engineered: `jue()`/`Bue` in main.js) -
 * reused here to find the same files, just surfaced as a numbered /files
 * list instead of a click target. */
const WIKILINK_RE = /!?\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
/** Common parameter names across providers' file-touching tools (Claude
 * Code's Write/Edit/Read/NotebookEdit all use file_path; other providers
 * vary) - checked generically rather than allow-listing exact tool names per
 * provider, since a false-positive candidate just gets filtered out later by
 * queueFileForSend's own existence check anyway. */
const TOOL_INPUT_PATH_KEYS = ['file_path', 'filePath', 'path', 'notebook_path', 'notebookPath'];

export default class WeChatBridgePlugin extends Plugin {
  private server: http.Server | null = null;
  private data: BridgeData = { ...DEFAULT_DATA };
  /** Pushes queued by the /listen poller, drained (ack-based, see AckQueue) by the relay's /pending polling. */
  private pendingPushes = new AckQueue<string>((items) => {
    this.data.pendingPushQueue = items;
    void this.saveData(this.data);
  });
  /** tab.id's currently being driven by this plugin's own sendChatMessage(), so
   * the /listen poller does not mistake a WeChat-originated turn for a desktop
   * one. A set, not a single flag, because sends to different tabs can now be
   * in flight concurrently (see sendQueues doc comment). */
  private sendingViaBridgeTabIds: Set<string> = new Set();
  /**
   * Bare (caption-less) inbound images, held indefinitely waiting for a
   * follow-up text message to combine with as their shared caption (or an
   * explicit /skip to send them alone) - see handleIncoming. Multiple bare
   * images sent back to back accumulate here instead of replacing each
   * other, so several photos plus one caption become a single turn. In-
   * memory only (not persisted): images lost across a plugin reload/crash
   * before a caption or /skip arrives are simply gone, same as any other
   * in-flight bridge state - not worth the complexity of persisting them.
   */
  private pendingImages: IncomingImage[] = [];
  private relayManager: RelayManager | null = null;
  private pluginDir: string | null = null;
  /**
   * Per-tab send queues, keyed by tab.id. A chat message to conversation A no
   * longer blocks a /switch, /new, /answer, /approve, or a message sent to a
   * *different* conversation - only two sends to the *same* tab still
   * serialize against each other (so they don't corrupt one turn). Quick
   * commands (everything except the final "send this as a chat message"
   * fallback) never touch this at all; they run immediately. This replaces
   * the old single global `busy` chain, which used to make every command -
   * even /switch - wait for whatever chat turn was already in flight, which
   * is exactly the deadlock that made /answer and /approve impossible: they
   * exist to unblock an in-flight turn, but couldn't run until it unblocked.
   */
  private sendQueues: Map<string, Promise<unknown>> = new Map();
  /**
   * Serializes getOrCreateWeChatTab() itself, not just sends against an
   * already-resolved tab. Needed specifically for the "no conversation bound
   * yet" (`this.data.conversationId === null`) branch: two /message calls
   * arriving close together (e.g. the WeChat user fires off two messages
   * before the first one's turn has created a conversation) would otherwise
   * each independently see "no tab yet" and call tabManager.createTab(),
   * spawning two separate conversations for what was meant to be one thread
   * - only the second call's tab ends up bound in data.conversationId, and
   * the first turn's reply is silently stranded on the discarded tab.
   */
  private getTabMutex: Promise<unknown> = Promise.resolve();
  /** Last blank tab the bridge created for `conversationId === null`. Reused
   * while it still has no conversation, so a send Claudian silently refuses
   * (sendMessage returns without starting a turn) can't make every following
   * WeChat message spawn yet another blank tab. */
  private lastBlankTabId: string | null = null;
  private observedInteractions = new WeakSet<ClaudianSessionInteractions>();
  /**
   * A single outstanding AskUserQuestion or approval request, surfaced via
   * pendingPushes and resolved by /answer or /approve. Adopted back from a
   * stale plugin instance across a reload via `__wechatPendingInteractive`
   * on the owning inputController - see installInteractiveHooks.
   */
  private pendingInteractive: PendingInteractive | null = null;
  /**
   * Per-tab progress cursor for /progressive mode, live only for the duration
   * of one queued send (created and torn down inside sendChatMessage). Tracks
   * how much of the in-flight turn's messages/blocks have already been
   * pushed to WeChat, so flushProgressive() only ever pushes each settled
   * chunk once.
   */
  private progressiveCursors: Map<string, { pushedMessageCount: number; pushedBlocksInCurrent: number; everPushed: boolean }> = new Map();
  /** Files queued by /send or /getfile, drained (ack-based, see AckQueue) by relay.py through /pending (same shape as pendingPushes for text). */
  private pendingFiles = new AckQueue<PendingFileItem>((items) => {
    this.data.pendingFileQueue = items;
    void this.saveData(this.data);
  });
  /**
   * The candidate list built by the most recent /files call, for /getfile N
   * to index into - same pattern as lastListedIds for /switch. Not
   * persisted (a reload losing "what /files last showed" is fine; just run
   * /files again).
   */
  private lastReferencedFiles: { display: string; absolutePath: string }[] = [];
  /** Loaded once in onload() from strings.json - see loadStrings(). */
  private strings: StringsData | null = null;
  private metaStore = new ConversationMetaStore(() => this.getClaudianPlugin().storage?.sessions);
  /** Owns /schedule end to end - see ScheduleManager. Deps are thin closures over this plugin's own state/helpers. */
  private scheduleManager = new ScheduleManager({
    getScheduledSends: () => this.data.scheduledSends,
    setScheduledSends: (list) => { this.data.scheduledSends = list; },
    saveData: () => this.saveData(this.data),
    t: (key, lang, ...args) => this.t(key, lang, ...args),
    sendToConversation: async (text, lang) => {
      const reply = await this.sendChatMessageQueued(text, lang);
      // Progressive replies already pushed every chunk themselves (see
      // sendChatMessage's `progressive && pushedAnything` branch, which
      // returns '' in that case) - only the non-progressive/no-chunk-yet
      // case still needs its result delivered here, since there's no
      // inbound HTTP request for a scheduled fire whose response could
      // otherwise carry it.
      if (reply) this.pendingPushes.push(reply);
    },
  });

  async onload() {
    const saved = await this.loadData();
    this.data = { ...DEFAULT_DATA, ...(saved ?? {}) };

    // Rehydrate anything that was still queued-but-unacked when this plugin
    // last unloaded (see onunload's flush and AckQueue's onChange) - a
    // reload must not silently drop content relay.py hadn't fetched yet.
    // relay.py itself restarts alongside this plugin (RelayManager, below),
    // so its own ack bookkeeping restarts at the same point too; nothing on
    // its side needs to "catch up" past that.
    if (this.data.pendingPushQueue.length > 0) this.pendingPushes.push(...this.data.pendingPushQueue);
    if (this.data.pendingFileQueue.length > 0) this.pendingFiles.push(...this.data.pendingFileQueue);

    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      this.pluginDir = path.join(adapter.getBasePath(), this.manifest.dir ?? `.obsidian/plugins/${this.manifest.id}`);
    }

    if (this.pluginDir) {
      await this.ensureEmbeddedAssets();
    }

    // Must happen before startServer(): handleIncoming() needs `this.strings`
    // for every reply it produces, including error replies to the very first
    // request. Kept as a plain JSON file next to main.js (see strings.json)
    // instead of a TS object literal so wording can be edited without
    // touching code or triggering a rebuild - a plain reload picks it up.
    await this.loadStrings();

    // Must finish (and, if it had to fall back to a non-default port, write
    // port.txt) before the relay is started, since relay.py reads that file
    // to know where to send messages.
    await this.startServer();

    this.registerInterval(window.setInterval(() => this.checkForDesktopActivity(), LISTEN_POLL_INTERVAL_MS));
    this.registerInterval(window.setInterval(() => void this.scheduleManager.checkDue(this.getLangSafe()), LISTEN_POLL_INTERVAL_MS));

    // Owns the whole "get connected" path so installing this plugin is enough
    // on its own: private Python env, one-time QR login, and the relay
    // process itself, all tied to this plugin's own lifetime. Runs in the
    // background; failures surface as Notices rather than blocking onload().
    if (this.pluginDir) {
      this.relayManager = new RelayManager(this.app, this.pluginDir);
      void this.relayManager.ensureRunning();
    }

    this.addSettingTab(new WeChatBridgeSettingTab(this.app, this));
  }

  async onunload() {
    // Flush whatever's in memory before the writes-in-flight it's built on
    // top of get cancelled by the unload itself. Most updates to `this.data`
    // (see checkForDesktopActivity, the /listen poller) call `void
    // this.saveData(this.data)` fire-and-forget on every tick rather than
    // awaiting it, since nothing in that hot loop can usefully block on a
    // disk write. That's fine as long as the plugin keeps running - the next
    // tick's write eventually lands - but a reload (disable+enable, or the
    // "Reload plugin" command) tears the plugin down immediately afterward;
    // if the in-flight write hadn't landed yet, data.json on disk is left
    // holding a stale, smaller `lastSeenMessageCount` than what was actually
    // already mirrored to WeChat. On the next load that stale count makes
    // checkForDesktopActivity think everything since it is still unseen and
    // re-push content the user already received - confirmed as the actual
    // cause of a real "为啥消息自动重发了" report, matching reload timestamps
    // in relay.log exactly to bursts of already-seen text reappearing. This
    // await guarantees the freshest in-memory state is the one actually on
    // disk by the time onload() runs again.
    await this.saveData(this.data);
    this.server?.close();
    this.server = null;
    this.relayManager?.stop();
  }

  /** Exposed for the settings tab (connection status, QR reconnect, restart/disconnect). */
  getRelayManager(): RelayManager | null {
    return this.relayManager;
  }

  /**
   * Ensures essential runtime assets (relay.py, strings.json) exist on disk.
   * - If installing fresh from the Obsidian Community Store (where only main.js
   *   and manifest.json are downloaded), this auto-extracts them on first load.
   * - If updating to a new release where either asset changed, this automatically
   *   overwrites the on-disk copy to keep them in lockstep with main.js.
   */
  private async ensureEmbeddedAssets(): Promise<void> {
    if (!this.pluginDir) return;
    await this.ensureFileMatches(path.join(this.pluginDir, 'relay.py'), EMBEDDED_RELAY_PY);
    await this.ensureFileMatches(path.join(this.pluginDir, STRINGS_FILE_NAME), EMBEDDED_STRINGS_JSON);
  }

  private async ensureFileMatches(targetPath: string, expectedContent: string): Promise<void> {
    try {
      const existing = await fs.readFile(targetPath, 'utf-8');
      if (existing === expectedContent) return;
    } catch {
      // Missing or unreadable: proceed to write
    }
    try {
      await fs.writeFile(targetPath, expectedContent, 'utf-8');
    } catch (e) {
      console.error(`[claudian-wechat] Failed to write embedded asset ${targetPath}:`, e);
    }
  }

  // ---- i18n: strings.json loading + lookup ----

  /**
   * Reads strings.json from the plugin folder (same place as main.js and
   * manifest.json - `this.pluginDir`). Falls back to an empty table (every
   * `t()` call then returns a visibly-broken `[[missing: key]]` placeholder
   * instead of throwing) rather than blocking the whole plugin on a single
   * malformed or missing file - a bridge that replies with placeholder text
   * is still debuggable; one that fails onload() entirely is not.
   */
  private async loadStrings(): Promise<void> {
    if (!this.pluginDir) {
      this.strings = { help: { zh: [], en: [] } };
      return;
    }
    try {
      const raw = await fs.readFile(path.join(this.pluginDir, STRINGS_FILE_NAME), 'utf-8');
      this.strings = JSON.parse(raw) as StringsData;
    } catch (e) {
      new Notice(`WeChat Bridge: failed to load ${STRINGS_FILE_NAME} (${e instanceof Error ? e.message : e})`);
      this.strings = { help: { zh: [], en: [] } };
    }
  }

  /**
   * Looks up `key` in strings.json for `lang` and substitutes `{0}`, `{1}`,
   * ... with `args` in order - the single call site every reply string in
   * this file goes through (replaces the old `pick(STRINGS.x, lang)(...)`
   * pattern; wording itself now lives entirely in strings.json, not here).
   */
  private t(key: string, lang: Lang, ...args: (string | number)[]): string {
    const entry = this.strings?.[key];
    if (!entry || Array.isArray(entry.zh)) return `[[missing string: ${key}]]`;
    const template = (entry as { zh: string; en: string })[lang];
    return args.length === 0 ? template : template.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
  }

  /** /help text. Only mentions /provider when more than one provider is actually enabled in Claudian.
   * The optional `?`-prefixed line in strings.json's help.zh/help.en is that /provider line; stripped
   * (and un-prefixed) here based on `showProviderCommand` instead of duplicating the whole list twice. */
  private buildHelpText(lang: Lang, showProviderCommand: boolean): string {
    const lines = this.strings?.help[lang] ?? [];
    return lines
      .filter((line) => !line.startsWith('?') || showProviderCommand)
      .map((line) => (line.startsWith('?') ? line.slice(1) : line))
      .join('\n');
  }

  /**
   * Binds the HTTP server, trying PREFERRED_PORT first and a handful of
   * fallbacks after it if that's already taken by something else on this
   * machine. Whichever port actually succeeds is written to `port.txt` next
   * to relay.py, which reads it on startup instead of assuming 39217 - so a
   * busy port degrades to "still works, just not on the default port"
   * instead of the whole bridge silently never coming up.
   */
  private async startServer(): Promise<void> {
    const server = http.createServer((req, res) => {
      if (req.method === 'GET' && req.url?.startsWith('/pending')) {
        // See AckQueue's doc comment: this used to clear both queues
        // unconditionally on every GET, which silently lost content whenever
        // the response didn't actually make it back to relay.py. Ack query
        // params let the client confirm what it actually finished
        // processing from the *previous* response before anything is
        // removed - anything unacked simply comes back in `pushes`/`files`
        // again below.
        const query = new URL(req.url, 'http://localhost').searchParams;
        const ackPush = query.get('ackPush');
        const ackFiles = query.get('ackFiles');
        if (ackPush !== null) this.pendingPushes.ack(Number(ackPush));
        if (ackFiles !== null) this.pendingFiles.ack(Number(ackFiles));

        const pushes = this.pendingPushes.snapshot().map(({ id, item }) => ({ id, text: item }));
        const files = this.pendingFiles.snapshot().map(({ id, item }) => ({ id, ...item }));
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        // `listening` lets the relay back off its poll rate while /listen is
        // off, instead of hitting this endpoint at a fixed interval forever
        // regardless of whether the feature is even in use.
        res.end(JSON.stringify({ ok: true, pushes, files, listening: this.data.listening, progressive: this.data.progressiveReply }));
        return;
      }

      if (req.method !== 'POST' || req.url !== '/message') {
        res.writeHead(404).end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => { chunks.push(chunk); });
      req.on('end', () => {
        // Concatenate raw bytes before decoding so a multi-byte UTF-8
        // character split across two TCP chunks never gets mis-decoded.
        const body = Buffer.concat(chunks).toString('utf8');
        // No global serialization here on purpose: a long-running chat turn
        // for one conversation must not block /switch, /new, /answer,
        // /approve, or a message aimed at a different conversation from being
        // handled right away (see sendQueues doc comment). Only sends to the
        // *same* tab still serialize against each other, inside
        // sendChatMessageQueued.
        this.handleIncoming(body)
          .then(
            (reply) => {
              res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: true, reply }));
            },
            (err) => {
              res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: String(err?.message ?? err) }));
            },
          );
      });
    });

    // Node 18+'s http.Server defaults to killing any request that takes
    // longer than 5 minutes end-to-end (`requestTimeout`), and any idle
    // connection past 5 minutes (`server.timeout`) - both meant for public-
    // facing servers guarding against slow-loris-style abuse, neither
    // relevant to a 127.0.0.1-only bridge. A real agentic Claudian turn
    // (several tool calls, a long-running build, etc.) can easily run past
    // 5 minutes: the request would then get killed *after* Claudian actually
    // finished and replied, but *before* that reply could be written to the
    // response - relay.py would see the connection reset (not a clean error,
    // just a dead socket) and the WeChat side would get nothing at all, with
    // no visible error, even though Claudian's own UI shows the turn
    // completed fine. Disabling both removes that ceiling entirely; nothing
    // else here depends on either timeout existing.
    server.requestTimeout = 0;
    server.timeout = 0;

    for (let attempt = 0; attempt < MAX_PORT_ATTEMPTS; attempt++) {
      const candidate = PREFERRED_PORT + attempt;
      const bound = await this.tryListen(server, candidate);
      if (bound) {
        this.server = server;
        if (this.pluginDir) {
          await fs.writeFile(path.join(this.pluginDir, 'port.txt'), String(candidate), 'utf-8').catch(() => {});
        }
        if (attempt > 0) {
          new Notice(`WeChat Bridge: port ${PREFERRED_PORT} was in use; using ${candidate} instead.`);
        }
        return;
      }
    }

    new Notice(
      `WeChat Bridge: could not bind any port in ${PREFERRED_PORT}-${PREFERRED_PORT + MAX_PORT_ATTEMPTS - 1}. ` +
      'The bridge is not running - free up one of those ports and reload the plugin.',
      20000,
    );
  }

  /** Resolves true if `server.listen(port, ...)` succeeded, false on EADDRINUSE (or any other bind error). */
  private tryListen(server: http.Server, port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const onError = () => {
        server.removeListener('listening', onListening);
        resolve(false);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(true);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });
  }

  private async handleIncoming(rawBody: string): Promise<string> {
    let text: string;
    // Optional inbound image (relay.py downloads+decrypts the WeChat CDN blob
    // and base64-encodes it before POSTing here - see IncomingImage below).
    let image: IncomingImage | undefined;
    try {
      const parsed = JSON.parse(rawBody);
      text = String(parsed.text ?? '').trim();
      if (
        parsed.image
        && typeof parsed.image.data === 'string'
        && typeof parsed.image.mediaType === 'string'
      ) {
        image = { data: parsed.image.data, mediaType: parsed.image.mediaType };
      }
    } catch {
      throw new Error(this.t('bodyMustBeJson', this.getLangSafe()));
    }
    const lang = this.getLangSafe();
    // A pure image message (no caption) has empty text - only reject the
    // request if there's neither text nor an image to act on.
    if (!text && !image) throw new Error(this.t('emptyText', lang));

    // A bare image (no caption in the same WeChat message) is not sent as
    // its own isolated turn right away - it's appended to a buffer, waiting
    // for a follow-up caption, until either one arrives as plain text or the
    // user explicitly sends it on its own with /skip. Multiple bare images
    // sent back to back (WeChat has no built-in multi-select-with-one-
    // caption flow) accumulate in the same buffer instead of replacing each
    // other, so "send 3 photos, then one caption" becomes a single turn with
    // all 3 images. No auto-timeout: a silent timed auto-send surprised more
    // than it helped (WeChat's own timing between picking photos and typing
    // a caption is unpredictable), and there's no way to guess *when* the
    // user is done adding photos or gave up on typing a caption, so it just
    // doesn't guess - see /skip below for the explicit "I'm done" signal.
    if (image && !text) {
      this.pendingImages.push(image);
      return this.t('imageBufferedWaitingCaption', lang);
    }

    // A plain text message (not a bridge command) arriving while images are
    // still buffered is treated as their caption - combine them into one
    // turn instead of disjoint ones.
    let images: IncomingImage[] | undefined = image ? [image] : undefined;
    if (this.pendingImages.length > 0 && text && !text.startsWith('/')) {
      images = this.pendingImages;
      this.pendingImages = [];
    }

    // Every bridge command is tried, in order, against `text`; the first
    // whose `match` succeeds runs and its result is the reply. None of these
    // touch sendChatMessageQueued - every one of them either reads in-memory
    // state directly or is explicitly meant to run immediately rather than
    // wait behind an in-flight chat turn (most importantly /answer, /approve
    // and /esc, which exist specifically to unblock or interrupt one).
    // Anything matching none of them (including Claude's own slash commands
    // like /compact, vault commands, and skills) falls through to the
    // regular queued chat send at the bottom - Claudian's own InputController
    // already detects and expands those, so this bridge does not special-
    // case them.
    for (const route of this.commandRoutes()) {
      const m = text.match(route.pattern);
      if (m) return await route.run(m, lang, images);
    }

    // Nothing matched. If this looks like a typo of one of *this bridge's
    // own* commands (e.g. "/lsit" for "/ls"), say so instead of silently
    // forwarding the typo on as if it were a prompt - the same "did you mean"
    // courtesy /usage-style CLIs give for a mistyped command. Deliberately
    // narrow: only fires when the first word is close to exactly one bridge
    // command and isn't itself a recognized command word (an exact word match
    // that reached here means the *arguments* were malformed, e.g. bare
    // "/goto" with no number - that's not a typo, so it still falls through
    // below unchanged). Claude's own native slash commands (/compact, vault
    // commands, skills, ...) are unrelated words and never close enough to
    // collide with this list, so this never intercepts those - they still
    // reach Claudian's own InputController exactly as before.
    const suggestion = this.suggestBridgeCommand(text);
    if (suggestion) return this.t('unknownCommandSuggestion', lang, suggestion.typed, suggestion.suggested);

    return await this.sendChatMessageQueued(text, lang, images);
  }

  /**
   * Every first-word command this bridge itself recognizes, derived straight
   * from commandRoutes() (one command's pattern can list several literal
   * words via alternation, e.g. `/(model|effort|permission)/` - see
   * extractCommandWords) rather than hand-maintained as a second, parallel
   * list that could silently drift out of sync with what's actually
   * registered there. Memoized: commandRoutes() itself doesn't change across
   * calls, only rebuilds cheap closures each time.
   */
  private bridgeCommandWordsCache: string[] | null = null;
  private getBridgeCommandWords(): string[] {
    if (!this.bridgeCommandWordsCache) {
      this.bridgeCommandWordsCache = this.commandRoutes().flatMap((route) => extractCommandWords(route.pattern));
    }
    return this.bridgeCommandWordsCache;
  }

  /**
   * If `text` starts with "/<word>" where <word> is a near-miss (edit
   * distance <=2, allowing adjacent-letter transpositions like "usgae" ->
   * "usage") of exactly one bridge command word - and not already an exact
   * match, which would mean a malformed-argument case instead of a typo -
   * returns `{typed, suggested}` for the reply. Otherwise null.
   */
  private suggestBridgeCommand(text: string): { typed: string; suggested: string } | null {
    const word = text.match(/^\/([a-zA-Z]+)/)?.[1]?.toLowerCase();
    const words = this.getBridgeCommandWords();
    if (!word || word.length < 3 || words.includes(word)) return null;
    let best: string | null = null;
    let bestDist = Infinity;
    for (const candidate of words) {
      const dist = damerauLevenshtein(word, candidate);
      if (dist < bestDist) {
        bestDist = dist;
        best = candidate;
      }
    }
    if (!best || bestDist > 2) return null;
    return { typed: `/${word}`, suggested: `/${best}` };
  }

  /** Handles `/skip`: sends every still-buffered image (see handleIncoming) on its own, right now, with no caption. */
  private async handleSkipCaptionCommand(lang: Lang): Promise<string> {
    const images = this.pendingImages;
    if (images.length === 0) return this.t('noPendingImage', lang);
    this.pendingImages = [];
    return await this.sendChatMessageQueued('', lang, images);
  }

  /**
   * Declarative table backing handleIncoming(): one entry per bridge slash
   * command, tried top-to-bottom against the inbound text. Built fresh per
   * call (cheap - a few dozen closures) rather than cached, so every `run`
   * can close over `this` without a separate bind step.
   */
  private commandRoutes(): { pattern: RegExp; run: (m: RegExpMatchArray, lang: Lang, images?: IncomingImage[]) => Promise<string> | string }[] {
    return [
      { pattern: /^\/answer\b/i, run: (m, lang) => this.handleAnswerCommand(m.input as string, lang) },
      { pattern: /^\/approve\b/i, run: (m, lang) => this.handleApproveCommand(m.input as string, lang) },
      { pattern: /^\/esc\b/i, run: (_m, lang) => this.handleEscCommand(lang) },
      { pattern: /^\/skip\b/i, run: (_m, lang) => this.handleSkipCaptionCommand(lang) },
      { pattern: /^\/files\b/i, run: (_m, lang) => this.listReferencedFiles(lang) },
      { pattern: /^\/getfile\b/i, run: (m, lang) => this.handleGetFileCommand(m.input as string, lang) },
      { pattern: /^\/send\s+(\S.*)$/i, run: (m, lang) => this.handleSendCommand(m[1].trim(), lang) },
      { pattern: /^\/send\b/i, run: (_m, lang) => this.t('sendUsage', lang) },
      { pattern: /^\/schedule\s+(\S.*)$/i, run: (m, lang) => this.scheduleManager.handleCommand(m[1].trim(), lang) },
      { pattern: /^\/schedule\b/i, run: (_m, lang) => this.t('scheduleUsage', lang) },
      { pattern: /^\/help\b/i, run: (_m, lang) => this.buildHelpText(lang, this.getEnabledProviders().length > 1) },
      { pattern: /^\/commands\b/i, run: (_m, lang) => this.listClaudeCommands(lang) },
      {
        pattern: /^\/(model|effort|permission)\s+(\S+)/i,
        run: async (_m, lang) =>
          (await this.runToolbarCommand(_m[1].toLowerCase() as ToolbarCommand, _m[2], lang)) ?? this.t('toolbarUnavailable', lang),
      },
      { pattern: /^\/effort\s*$/i, run: async (_m, lang) => (await this.runToolbarCommand('effort', '', lang)) ?? this.t('toolbarUnavailable', lang) },
      { pattern: /^\/model\s*$/i, run: async (_m, lang) => (await this.runToolbarCommand('model', '', lang)) ?? this.t('toolbarUnavailable', lang) },
      { pattern: /^\/permission\s*$/i, run: async (_m, lang) => (await this.runToolbarCommand('permission', '', lang)) ?? this.t('toolbarUnavailable', lang) },
      { pattern: /^\/mode(?:\s+(\S+))?\s*$/i, run: async (m, lang) => (await this.runToolbarCommand('mode', m[1] ?? '', lang)) ?? this.t('toolbarUnavailable', lang) },
      { pattern: /^\/fast(?:\s+(on|off))?\s*$/i, run: async (m, lang) => (await this.runToolbarCommand('fast', m[1]?.toLowerCase() ?? '', lang)) ?? this.t('toolbarUnavailable', lang) },
      { pattern: /^\/provider\s+(\S+)/i, run: (m, lang) => this.switchProvider(m[1].toLowerCase(), lang) },
      { pattern: /^\/provider\b/i, run: (_m, lang) => this.t('providerUsage', lang, this.getEnabledProviders().join(', ')) },
      { pattern: /^\/ls(?:\s+(all))?\b/i, run: (m, lang) => this.listConversations(lang, Boolean(m[1])) },
      { pattern: /^\/goto\s+(\d+)/i, run: (m, lang) => this.switchConversation(Number(m[1]), lang) },
      { pattern: /^\/status\b/i, run: (_m, lang) => this.statusText(lang) },
      { pattern: /^\/hist\s+(\d+)\b/i, run: (m, lang) => this.showHistory(Number(m[1]), lang) },
      { pattern: /^\/hist\b/i, run: (_m, lang) => this.listHistory(lang) },
      { pattern: /^\/listen\s+(on|off)\b/i, run: (m, lang) => this.setListening(m[1].toLowerCase() === 'on', lang) },
      { pattern: /^\/listen\b/i, run: (_m, lang) => this.t('listenUsage', lang) },
      {
        pattern: /^\/progressive\s+(on|off)\b/i,
        run: async (m, lang) => {
          this.data.progressiveReply = m[1].toLowerCase() === 'on';
          await this.saveData(this.data);
          return this.t(this.data.progressiveReply ? 'progressiveOn' : 'progressiveOff', lang);
        },
      },
      { pattern: /^\/progressive\b/i, run: (_m, lang) => this.t('progressiveUsage', lang) },
      {
        pattern: /^\/new\b/i,
        run: async (_m, lang) => {
          this.data.conversationId = null;
          await this.saveData(this.data);
          return this.t('newConversationStarted', lang);
        },
      },
    ];
  }

  // ---- locale ----

  private getLangSafe(): Lang {
    try {
      const locale = this.getClaudianPlugin().settings?.locale;
      return typeof locale === 'string' && locale.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    } catch {
      return 'en';
    }
  }

  // ---- Claude's own slash commands (discovery only; sending them is just a normal message) ----

  private async listClaudeCommands(lang: Lang): Promise<string> {
    const tab = await this.getOrCreateWeChatTab();
    // Must resolve the tab manager that actually owns `tab` - with dual-pane
    // (2.1.0+) that isn't necessarily getAllViews()[0] (see the same concern
    // in getOrCreateWeChatTab). getSdkCommands(tab.id) against the wrong
    // pane's tab manager would look up an id it's never seen. Same shared
    // lookup resolveOrCreateTab uses, for exactly the same reason.
    const { tabManager } = await this.resolveViewAndTabManager(this.getClaudianPlugin(), this.data.conversationId, lang);

    const catalog = tab.providerCatalogResolver?.() ?? tabManager.commandDiscovery?.getProviderCatalogConfig(tab);
    const commands: ClaudianSlashCommand[] = tabManager.getSdkCommands
      ? await tabManager.getSdkCommands(tab.id)
      : (await catalog?.discovery.load())?.items ?? [];
    if (commands.length === 0) return this.t('noClaudeCommands', lang);

    const lines: string[] = [this.t('claudeCommandsHeader', lang)];
    for (const cmd of commands) {
      const hint = cmd.argumentHint ? ` ${cmd.argumentHint}` : '';
      const desc = cmd.description ? ` — ${cmd.description}` : '';
      lines.push(`/${cmd.name}${hint}${desc}`);
    }
    return lines.join('\n');
  }

  // ---- settings commands: /model, /effort, /permission ----

  /**
   * /model, /effort, /permission, /mode, /fast against the bridge tab's own
   * input toolbar (see claudianToolbar.ts) - lists exactly what the desktop
   * dropdowns show and applies through the same handlers a click runs.
   * `arg === ''` lists; otherwise it's a 1-based index, value, or label.
   * Returns null when this Claudian build has no such toolbar, so callers
   * can fall back to the older settings-write path.
   */
  private async runToolbarCommand(cmd: ToolbarCommand, arg: string, lang: Lang): Promise<string | null> {
    let tab: ClaudianTab;
    try {
      tab = await this.getOrCreateWeChatTab();
    } catch {
      return null;
    }
    if (tab.controllers.sideChatController?.destination === 'side') {
      return this.t('toolbarSideChat', lang);
    }
    const cb = getToolbar(tab);
    if (!cb) return null;

    const current = this.t('modelsCurrentMarker', lang);
    const render = (header: string, options: ToolbarOption[], currentValue: string | undefined) => [
      header,
      ...options.map((o, i) => {
        const name = o.label && o.label !== o.value ? `${o.label} (${o.value})` : o.value;
        const group = o.providerLabel ?? o.group;
        return `${i + 1}. ${group ? `[${group}] ` : ''}${name}${o.value === currentValue ? ` ${current}` : ''}`;
      }),
      '',
      this.t('toolbarUsage', lang, `/${cmd}`),
    ].join('\n');
    const apply = async (options: ToolbarOption[], run: (value: string) => Promise<void>) => {
      const picked = pickOption(options, arg);
      if (!picked) return this.t('optionInvalid', lang, arg, `/${cmd}`);
      await run(picked.value);
      refreshToolbar(tab);
      return this.t('settingApplied', lang, cmd, picked.label || picked.value);
    };

    switch (cmd) {
      case 'model': {
        const options = modelOptions(cb);
        if (options.length === 0) return this.t('toolbarNone', lang, cmd);
        return arg ? apply(options, (v) => cb.onModelChange(v)) : render(this.t('toolbarHeader', lang, cmd), options, cb.getSettings().model);
      }
      case 'effort': {
        const state = reasoningState(cb);
        if (!state) return this.t('toolbarNone', lang, cmd);
        return arg ? apply(state.options, (v) => setReasoning(cb, v, state.adaptive)) : render(this.t('toolbarHeader', lang, cmd), state.options, state.current);
      }
      case 'permission': {
        const perm = permissionOptions(cb);
        if (!perm) return this.t('toolbarNone', lang, cmd);
        return arg ? apply(perm.options, (v) => cb.onPermissionModeChange(v)) : render(this.t('toolbarHeader', lang, cmd), perm.options, perm.current);
      }
      case 'mode': {
        const mode = modeSelector(cb);
        if (!mode || !cb.onModeChange) return this.t('toolbarNone', lang, cmd);
        return arg ? apply(mode.options, cb.onModeChange.bind(cb)) : render(this.t('toolbarHeader', lang, cmd), mode.options, mode.value);
      }
      case 'fast': {
        const toggle = serviceTierToggle(cb);
        if (!toggle) return this.t('toolbarNone', lang, cmd);
        const turnOn = arg === 'on' ? true : arg === 'off' ? false : !toggle.isActive;
        await cb.onServiceTierChange(turnOn ? toggle.activeValue : toggle.inactiveValue);
        refreshToolbar(tab);
        return this.t('settingApplied', lang, cmd, turnOn ? toggle.activeLabel : toggle.inactiveLabel);
      }
    }
  }

  // ---- provider selection (only relevant for users with more than one Claudian provider enabled) ----

  /** Every provider id Claudian actually has enabled right now. */
  private getEnabledProviders(): ProviderId[] {
    const configs = this.getClaudianPlugin().settings?.providerConfigs ?? {};
    // Claudian 2.3+ gives claude an on/off switch too (default on).
    return ALL_PROVIDER_IDS.filter((id) => (configs[id]?.enabled ?? id === 'claude') === true);
  }

  /**
   * The provider a settings command or a new conversation should target:
   * the bound conversation's own provider (from its session metadata) if
   * there is one - Claudian doesn't allow changing a bound conversation's
   * provider anyway - otherwise whatever /provider last selected for the
   * next new conversation, defaulting to claude.
   */
  private resolveActiveProviderId(metas: ConversationMeta[]): ProviderId {
    if (this.data.conversationId) {
      const meta = metas.find((m) => m.id === this.data.conversationId);
      if (meta?.providerId && (ALL_PROVIDER_IDS as readonly string[]).includes(meta.providerId)) {
        return meta.providerId as ProviderId;
      }
    }
    return this.data.providerId ?? 'claude';
  }

  /**
   * Whether `providerId` is the one Claudian's own UI is currently showing
   * (i.e. its flat `settings.model`/`settings.effortLevel`/... fields refer
   * to it, rather than needing the `savedProviderX` map for any other
   * provider) - the same distinction Claudian's own
   * ProviderSettingsCoordinator.commitProviderSettingsSnapshot makes on
   * write. One shared check instead of four separately-written copies of the
   * same `providerId === (settings.settingsProvider ?? 'claude')` expression.
   */
  private isProviderActiveInUi(providerId: ProviderId, settings: Record<string, any>): boolean {
    return providerId === (settings.settingsProvider ?? 'claude');
  }

  /**
   * 解析指定供应商应当使用的默认或已保存模型 ID。
   * 所有供应商一视同仁：当前模型 → savedProviderModel[id] → Claudian 已发现模型里的默认/第一个。
   * 不硬编码任何模型名；都没有时返回 ''，交给 Claudian 自己选默认模型。
   */
  private resolveDefaultModelForProvider(providerId: ProviderId, settings: Record<string, any>): string {
    const activeModel = this.isProviderActiveInUi(providerId, settings) && typeof settings.model === 'string' && settings.model
      ? settings.model
      : undefined;

    const lastSelected = settings.lastSelectedChatModel;
    const saved = (lastSelected?.providerId === providerId ? lastSelected.model : undefined)
      || activeModel || settings.savedProviderModel?.[providerId];
    if (typeof saved === 'string' && saved) return saved;

    const discovered = settings.providerConfigs?.[providerId]?.discoveredModels;
    if (Array.isArray(discovered) && discovered.length > 0) {
      const defaultEntry = discovered.find((d: any) => d?.isDefault) || discovered[0];
      const id = WeChatBridgePlugin.firstString(defaultEntry?.encodedId, defaultEntry?.value, defaultEntry?.model, defaultEntry?.rawId, defaultEntry?.id);
      if (id) return id;
    }
    return '';
  }

  private async switchProvider(name: string, lang: Lang): Promise<string> {
    const enabled = this.getEnabledProviders();
    if (!(enabled as string[]).includes(name)) {
      return this.t('providerUnknown', lang, name, enabled.join(', '));
    }
    const providerId = name as ProviderId;
    const claudian = this.getClaudianPlugin();
    if (claudian.views && claudian.providerHost) {
      const tab = await this.getOrCreateWeChatTab(null, true, providerId);
      if (tab.controllers.sideChatController?.destination === 'side') return this.t('toolbarSideChat', lang);
      if (!await this.selectDraftProvider(tab, providerId, claudian.settings)) {
        return this.t('providerNoModel', lang, providerId);
      }
    } else {
      const settingsHost = claudian.providerHost ?? claudian;
      if (!settingsHost.mutateSettings) return this.t('toolbarUnavailable', lang);
      await settingsHost.mutateSettings((settings) => {
        const targetModel = this.resolveDefaultModelForProvider(providerId, settings);
        settings.settingsProvider = providerId;
        if (targetModel) {
          settings.lastSelectedChatModel = { providerId, model: targetModel };
          settings.model = targetModel;
          if (!settings.savedProviderModel || typeof settings.savedProviderModel !== 'object') {
            settings.savedProviderModel = {};
          }
          settings.savedProviderModel[providerId] = targetModel;
        }
      });
      this.lastBlankTabId = null;
      for (const view of this.getClaudianViews(claudian)) {
        view.refreshModelSelector?.();
      }
    }
    this.data.providerId = providerId;
    this.data.conversationId = null;
    await this.saveData(this.data);
    return this.t('providerSwitched', lang, name);
  }

  private async selectDraftProvider(tab: ClaudianTab, providerId: ProviderId, settings: Record<string, any>): Promise<boolean> {
    const toolbar = getToolbar(tab);
    if (!toolbar) return false;
    const options = modelOptions(toolbar).filter((option) => option.providerId === providerId);
    const preferred = this.resolveDefaultModelForProvider(providerId, settings);
    const option = options.find(({ value }) => value === preferred) ?? options[0];
    if (!option) return false;
    if (tab.providerId !== providerId || toolbar.getSettings().model !== option.value) {
      await toolbar.onModelChange(option.value);
    }
    return tab.providerId === providerId && toolbar.getSettings().model === option.value;
  }

  /** Returns the first argument that is a non-empty string, else undefined. */
  private static firstString(...vals: unknown[]): string | undefined {
    for (const v of vals) {
      if (typeof v === 'string' && v) return v;
    }
    return undefined;
  }

  // ---- conversation list / switch / new ----
  // (disk-reading logic itself lives in ConversationMetaStore - see this.metaStore)

  private async listConversations(lang: Lang, showAll: boolean): Promise<string> {
    const metas = await this.metaStore.readAll();
    // Always recorded in full (not truncated to what's displayed) so /switch
    // N still resolves correctly for any N within the real list, even one
    // past what a default (non-"all") /list actually printed.
    this.data.lastListedIds = metas.map((m) => m.id);
    void this.saveData(this.data);

    if (metas.length === 0) return this.t('noConversations', lang);

    const shown = showAll ? metas : metas.slice(0, LIST_DEFAULT_LIMIT);
    const localeTag = lang === 'zh' ? 'zh-CN' : 'en-US';
    const lines = shown.map((m, i) => {
      const marker = m.id === this.data.conversationId ? this.t('current', lang) : '';
      const key = conversationSortKey(m);
      const when = key ? new Date(key).toLocaleString(localeTag) : '';
      return `${i + 1}. ${m.title || this.t('untitled', lang)}${marker} — ${when}`;
    });
    if (!showAll && metas.length > LIST_DEFAULT_LIMIT) {
      lines.push(this.t('listTruncated', lang, metas.length - LIST_DEFAULT_LIMIT));
    }
    return lines.join('\n');
  }

  private async switchConversation(index: number, lang: Lang): Promise<string> {
    const ids = this.data.lastListedIds;
    if (ids.length === 0) return this.t('switchNeedsListFirst', lang);
    const id = ids[index - 1];
    if (!id) return this.t('outOfRange', lang, ids.length);

    const meta = await this.metaStore.load(id);
    if (!meta) return this.t('conversationUnavailable', lang);

    const tab = await this.getOrCreateWeChatTab(id);
    if (tab.conversationId !== id) return this.t('conversationUnavailable', lang);

    this.data.conversationId = id;
    await this.saveData(this.data);
    this.installInteractiveHooks(tab);

    const title = this.titleFor(id, [meta]);
    return this.t('switchedTo', lang, title);
  }

  // ---- status: current model / effort / permission / listening ----

  private async statusText(lang: Lang): Promise<string> {
    const settings = this.getClaudianPlugin().settings ?? {};
    const metas = await this.metaStore.readAll();
    const providerId = this.resolveActiveProviderId(metas);
    // The flat fields (settings.model etc.) only reflect whichever provider
    // is currently shown in Claudian's own UI (settings.settingsProvider);
    // for any other provider, its last value lives in the savedProviderX map
    // instead (see applySettingsCommand for the same distinction on write).
    const isActiveInUi = this.isProviderActiveInUi(providerId, settings);
    const sessionModel = metas.find((meta) => meta.id === this.data.conversationId)?.selectedModel;
    const model = sessionModel ?? (isActiveInUi ? settings.model : settings.savedProviderModel?.[providerId]);
    const effort = isActiveInUi ? settings.effortLevel : settings.savedProviderEffort?.[providerId];
    const permission = isActiveInUi ? settings.permissionMode : settings.savedProviderPermissionMode?.[providerId];

    const base = this.t('statusTemplate', lang, 
      String(model ?? '?'),
      String(effort ?? '?'),
      String(permission ?? '?'),
    );
    const providerLine = this.getEnabledProviders().length > 1
      ? `\n${this.t('providerLabel', lang)}${providerId}`
      : '';
    const listeningWord = this.data.listening
      ? this.t('statusListeningOn', lang)
      : this.t('statusListeningOff', lang);
    const progressiveWord = this.data.progressiveReply
      ? this.t('statusListeningOn', lang)
      : this.t('statusListeningOff', lang);
    // Reuses the same usage lookup real turn replies append - /status just
    // reads it on demand instead of waiting for a turn to trigger it.
    const ctxLine = await this.contextWindowLine(this.data.conversationId, lang);
    const ctxSuffix = ctxLine ? `\n${ctxLine}` : '';
    return `${base}${providerLine}\n${this.t('statusListeningLabel', lang)}${listeningWord}\n${this.t('statusProgressiveLabel', lang)}${progressiveWord}${ctxSuffix}`;
  }

  // ---- /listen on|off: mirror desktop-originated turns to WeChat ----

  private async setListening(on: boolean, lang: Lang): Promise<string> {
    this.data.listening = on;
    if (on) {
      // Scoped to whichever conversation is currently bound - switching to a
      // different one afterward (via /switch or /new) must not carry this
      // along; checkForDesktopActivity() checks this against the live
      // conversationId on every tick. `null` here just means "no conversation
      // yet"; it gets filled in the first time one actually exists (see
      // checkForDesktopActivity and sendChatMessage, which both write
      // data.conversationId once Claudian assigns one).
      this.data.listeningConversationId = this.data.conversationId;
      // Baseline against the bound tab's current message count so turning
      // listening on doesn't immediately re-push everything already said.
      // Only look the tab up if a conversation already exists - doing this
      // unconditionally would create a brand-new blank conversation as a side
      // effect of merely toggling /listen on.
      if (this.data.conversationId) {
        try {
          const tab = await this.getOrCreateWeChatTab();
          this.data.lastSeenMessageCount = tab.state.messages.length;
          this.data.lastSeenConversationId = tab.conversationId;
        } catch {
          this.data.lastSeenMessageCount = 0;
          this.data.lastSeenConversationId = this.data.conversationId;
        }
      } else {
        this.data.lastSeenMessageCount = 0;
        this.data.lastSeenConversationId = null;
      }
    }
    await this.saveData(this.data);
    return this.t(on ? 'listenOn' : 'listenOff', lang);
  }

  /**
   * Runs on a timer. Two independent things happen here, both driven off the
   * same message-count-growth detection:
   *
   *  1. Autonomous continuations of the currently WeChat-bound conversation
   *     (a scheduled/cron wakeup resuming it, a background task finishing,
   *     etc.) - these are mirrored unconditionally, regardless of /listen.
   *     This conversation *is* the WeChat conversation; if Claudian says
   *     something new in it, WeChat should hear it no matter what triggered
   *     that turn. Gating this behind /listen (as an earlier version of this
   *     function did) was the actual bug behind a real user report: such
   *     replies showed up in Claudian's desktop UI but never reached WeChat,
   *     because /listen is normally left off (it's a separate opt-in for
   *     mirroring desktop-*typed* prompts, and most WeChat-only usage never
   *     turns it on).
   *  2. Desktop-typed prompts (a message with a `role: 'user'` entry in the
   *     growth) - mirroring *these* is the actual /listen feature described
   *     in listenOn's string, and stays gated on it plus its own
   *     conversation scoping (listeningConversationId), so toggling /listen
   *     on in one conversation doesn't silently start following a different
   *     one later just because it happens to be the bound one by then.
   */
  private async checkForDesktopActivity(): Promise<void> {
    if (!this.data.conversationId) return;

    // /listen's own scope tracking (opt-in, feature #2 above) - independent
    // of the resync logic below, which tracks whichever conversation is
    // *currently* bound for feature #1 regardless of /listen.
    if (this.data.listening) {
      if (this.data.listeningConversationId === null) {
        this.data.listeningConversationId = this.data.conversationId;
        void this.saveData(this.data);
      }
    }
    const listenScopeOk = this.data.listening && this.data.listeningConversationId === this.data.conversationId;

    let tab: ClaudianTab;
    try {
      tab = await this.getOrCreateWeChatTab(undefined, false);
    } catch {
      return; // No Claudian view open yet, or similar transient state; try again next tick.
    }
    // A bridge-driven send to this exact tab is in flight; its own reply path
    // (sendChatMessage/sendChatMessageQueued) reports it, not this poller.
    if (this.sendingViaBridgeTabIds.has(tab.id)) return;

    const messages = tab.state.messages;

    // lastSeenMessageCount is only meaningful against the conversation it was
    // counted for. If the bound conversation changed since the last tick
    // (via /switch, /new, or a blank tab just getting assigned its first real
    // id), resync to the current end instead of comparing counts across two
    // unrelated conversations - that would either replay the "new" one's
    // entire history as if it just happened, or (if it happens to be longer)
    // silently swallow real growth because the stale count is already past
    // it.
    if (this.data.lastSeenConversationId !== tab.conversationId) {
      this.data.lastSeenConversationId = tab.conversationId;
      this.data.lastSeenMessageCount = messages.length;
      void this.saveData(this.data);
      return;
    }

    // `messages.length` is used as a growth counter, but it isn't guaranteed
    // to only grow: /compact and rewind can replace the array with a shorter
    // one. Without this check, a shrink would leave lastSeenMessageCount
    // permanently above the real length, and `messages.length <= lastSeen`
    // would then hold forever - /listen would go silent until enough new
    // messages accumulated to climb back past the old high-water mark. Treat
    // a shrink as "resync to the current end" instead: we can't know which of
    // the remaining messages are "new" after a rewind/compact, so we don't
    // try to reconstruct and push a partial turn - we just stop missing
    // everything that comes after.
    if (messages.length < this.data.lastSeenMessageCount) {
      this.data.lastSeenMessageCount = messages.length;
      void this.saveData(this.data);
      return;
    }

    if (messages.length === this.data.lastSeenMessageCount) return;

    // Growth detected - but Claudian appends the user turn (and the
    // assistant's placeholder message) to `state.messages` the instant the
    // user hits send, then streams text into that same message object as it
    // generates, long before there's any real content in it. An earlier
    // version of this check reported the turn right here, extracted no text
    // from the still-empty placeholder, and immediately pushed the scary
    // "this turn produced no text" message even though the desktop turn was
    // still actively generating - and then tried to infer "done" purely by
    // fingerprinting message content across polls, which added several
    // seconds of pure latency on every single turn and could still misfire.
    //
    // `state.isStreaming` is Claudian's own real signal for this (set true at
    // the start of executeSendMessage, cleared when the turn finishes,
    // errors, or is cancelled - shared by every provider's UI-level state
    // class). Just wait for it to go false instead of guessing from content.
    if (tab.state.isStreaming) return;

    const newMessages = messages.slice(this.data.lastSeenMessageCount);
    this.data.lastSeenMessageCount = messages.length;
    void this.saveData(this.data);

    // A typed-in-desktop turn always has a `user` message in the growth; a
    // turn Claudian ran on its own initiative (a scheduled/cron wakeup
    // resuming this same conversation, an autonomous continuation, etc.)
    // does not - it's pure assistant output appended without anything the
    // bridge would recognize as a prompt. This used to be treated as "no new
    // turn, discard" (comment: "Pure assistant-only growth (e.g. a resumed
    // stream); nothing new to report"), which was really working around a
    // *different* bug: before onunload() flushed data.json on every plugin
    // reload (see that fix), a reload could leave lastSeenMessageCount stale
    // on disk, and Claudian reloading/re-populating its own message array
    // afterward would look exactly like "assistant-only growth" even though
    // nothing new had actually happened - discarding it was the safe
    // default. Now that staleness is fixed at the source, the only thing
    // still reaching this branch in practice is a genuine no-prompt turn,
    // and silently dropping it is a real gap, not a safety net: a scheduled
    // wakeup that fires a reply is exactly the kind of thing worth mirroring,
    // and confirmed via user report as arriving in Claudian but never
    // reaching WeChat. A prompted turn, on the other hand, only gets mirrored
    // when /listen is explicitly on and scoped to this conversation (see
    // listenScopeOk above) - see feature #2 in this function's doc comment.
    const promptMsg = newMessages.find((m) => m.role === 'user');
    if (promptMsg && !listenScopeOk) return;

    const lang = this.getLangSafe();
    const { text: reply, compacted } = this.extractDispatchText(newMessages, lang);
    if (!reply.trim()) return; // Genuinely nothing new (e.g. a compact boundary with no narrative text) - see extractDispatchText.

    const metas = await this.metaStore.readAll();
    const title = this.titleFor(tab.conversationId, metas);
    // Right after a /compact, Claudian's own conversation-meta usage numbers
    // haven't necessarily caught up yet, so appending them here would show
    // the *pre-compact* context size right next to a "context was compacted"
    // message - confusing, and the opposite of what that line is for. Skip it
    // for compact turns; the point of this reply is just "compaction
    // succeeded", not a token count.
    const ctxLine = compacted ? null : await this.contextWindowLine(tab.conversationId, lang);
    const body = ctxLine ? `${reply}\n\n${ctxLine}` : reply;
    this.pendingPushes.push(
      promptMsg
        ? this.t('desktopTurnTemplate', lang, title, promptMsg.content.trim(), body)
        : this.t('desktopAutoTurnTemplate', lang, title, body),
    );
  }

  // ---- history: list past turns in the current conversation, and view one reply ----

  private getUserMessageIndices(messages: ClaudianChatMessage[]): number[] {
    const indices: number[] = [];
    messages.forEach((m, i) => {
      if (m.role === 'user') indices.push(i);
    });
    return indices;
  }

  /** Shared by every call site that needs "the title of this conversation, or
   * something reasonable if it has none" - the raw id as a last resort,
   * '?' only if there's no id at all. */
  private titleFor(conversationId: string | null, metas: ConversationMeta[]): string {
    return metas.find((m) => m.id === conversationId)?.title ?? conversationId ?? '?';
  }

  private truncate(text: string, max: number): string {
    const flat = text.trim().replace(/\s+/g, ' ');
    return flat.length > max ? `${flat.slice(0, max)}…` : flat;
  }

  private formatK(n: number): string {
    return `${Math.round(n / 1000)}k`;
  }

  /** Appended to real turn replies (normal and /listen) so you can see how full the context window is at a glance. */
  private async contextWindowLine(conversationId: string | null, lang: Lang): Promise<string | null> {
    if (!conversationId) return null;
    // Bypass the meta cache: this is read right after a turn just completed,
    // and the whole point is to report that turn's up-to-date usage, not a
    // pre-turn snapshot the cache may still be holding.
    this.metaStore.invalidate();
    const metas = await this.metaStore.readAll();
    const usage = metas.find((m) => m.id === conversationId)?.usage;
    // Explicit null/undefined checks, not `!usage.contextTokens` - a
    // conversation that has genuinely used 0 tokens so far (e.g. right after
    // /new, before the first reply's usage lands in meta) has
    // contextTokens === 0, which is falsy but not "no data yet".
    if (usage?.contextTokens == null || !usage?.contextWindow) return null;
    return this.t('contextWindowLine', lang, 
      this.formatK(usage.contextTokens),
      this.formatK(usage.contextWindow),
    );
  }

  private async listHistory(lang: Lang): Promise<string> {
    const tab = await this.getOrCreateWeChatTab();
    // Claudian's `messages` getter returns a fresh array copy on every access
    // (ChatState spreads its internal array each time); read it once and
    // reuse the local reference instead of re-invoking the getter per index.
    const messages = tab.state.messages;
    const userIndices = this.getUserMessageIndices(messages);
    if (userIndices.length === 0) return this.t('histEmpty', lang);

    const lines: string[] = [this.t('histHeader', lang)];
    userIndices.forEach((msgIndex, i) => {
      lines.push(`${i + 1}. ${this.truncate(messages[msgIndex].content, 40)}`);
    });
    return lines.join('\n');
  }

  private async showHistory(index: number, lang: Lang): Promise<string> {
    const tab = await this.getOrCreateWeChatTab();
    const messages = tab.state.messages;
    const userIndices = this.getUserMessageIndices(messages);
    if (userIndices.length === 0) return this.t('histEmpty', lang);

    const msgIndex = userIndices[index - 1];
    if (msgIndex === undefined) return this.t('outOfRange', lang, userIndices.length);

    // Same reply-filtering rule as a live turn: only the assistant's final
    // text is shown, from just after this user message up to the next one.
    const nextUserIndex = userIndices[index] ?? messages.length;
    const turnMessages = messages.slice(msgIndex + 1, nextUserIndex);
    return this.extractDispatchText(turnMessages, lang).text;
  }

  // ---- chat message injection ----

  /**
   * Entry point used by handleIncoming(). Resolves the target tab *before*
   * queuing, then queues only the actual send against that specific tab's
   * own queue - so a slow turn on tab A never delays a message aimed at tab
   * B (a different conversation), and a /switch or /new that runs in between
   * (outside this queue entirely - see handleIncoming) is never blocked by
   * either.
   */
  private async sendChatMessageQueued(text: string, lang: Lang, images?: IncomingImage[]): Promise<string> {
    const tab = await this.getOrCreateWeChatTab();
    // Snapshot which conversation this send targets and which one is
    // "current" *before* queuing, not after: if the user fires off /switch or
    // /new while this send is still waiting in line, this call must still
    // finish delivering the turn it was actually asked to send, to the
    // conversation it was actually sent to - only the *labeling* of the
    // reply (see sendChatMessage) depends on whether that's still the
    // "current" one by the time it completes.
    const conversationIdAtQueueTime = this.data.conversationId;
    const previous = this.sendQueues.get(tab.id) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(() => this.sendChatMessage(tab, text, lang, images, conversationIdAtQueueTime));
    // Store a settle-agnostic tail so the *next* queued send for this tab
    // waits for this one regardless of whether it threw, without this
    // rejection also propagating to whoever's awaiting `run` for the reply.
    this.sendQueues.set(tab.id, run.catch(() => {}));
    return run;
  }

  private async sendChatMessage(
    tab: ClaudianTab,
    text: string,
    lang: Lang,
    images: IncomingImage[] | undefined,
    conversationIdAtQueueTime: string | null,
  ): Promise<string> {
    if (!tab.controllers.inputController) {
      throw new Error(this.t('tabNotReady', lang));
    }

    // Instead of trusting the tab object resolved back when this send was
    // queued (which may have since been repurposed by a desktop-side
    // conversation switch happening *in that exact tab* - see
    // resolveOrCreateTab's doc comment), re-locate the actual tab for
    // conversationIdAtQueueTime right before sending, the same way /goto
    // finds a conversation's tab: by id, across every pane, reopening it if
    // it was closed - rather than a raw JS-object reference that can go
    // stale. This shrinks the "sent into the wrong conversation" window to
    // effectively zero instead of merely detecting it after the fact.
    if (conversationIdAtQueueTime) {
      tab = await this.getOrCreateWeChatTab(conversationIdAtQueueTime);
      if (!tab.controllers.inputController) throw new Error(this.t('tabNotReady', lang));
    }
    if (tab.state.isStreaming || tab.controllers.inputController.queue?.message) {
      return this.t('sendNotAccepted', lang);
    }

    this.sendingViaBridgeTabIds.add(tab.id);
    try {
      // The user's currently-open note in Obsidian - whatever that happens to
      // be, unrelated to this conversation - would otherwise silently ride
      // along as `<linked_content>` on a new conversation's first turn (see
      // ClaudianTab.ui's linkedContentController doc comment). WeChat has no
      // way to see or veto that, so pre-empt it before every bridge-driven send.
      //
      // Best-effort: selectExplicit throws once the conversation is locked
      // (nothing to pre-empt then), and a future Claudian reshaping this
      // internal must not abort delivering the user's message.
      if (tab.state.messages.length === 0) {
        try {
          tab.ui.linkedContentController?.selectExplicit(null);
        } catch { /* locked or reshaped - nothing to do */ }
      }

      const beforeCount = tab.state.messages.length;
      // Reconstruct the same shape Claudian's own paste/drop handler builds
      // (id/name/mediaType/data/size/source) - inputController.sendMessage
      // doesn't care how an image got attached, only that it matches this shape.
      const attachments: ClaudianImageAttachment[] = (images ?? []).map((image, i) => ({
            id: `wechat-${Date.now()}-${i}`,
            name: `wechat-image-${i}.${image.mediaType.split('/')[1] ?? 'jpg'}`,
            mediaType: image.mediaType,
            data: image.data,
            size: Math.ceil((image.data.length * 3) / 4),
            source: 'wechat' as const,
          }));

      const progressive = this.data.progressiveReply;
      let progressiveTimer: number | null = null;
      let pushedAnything = false;
      if (progressive) {
        this.progressiveCursors.set(tab.id, { pushedMessageCount: 0, pushedBlocksInCurrent: 0, everPushed: false });
        progressiveTimer = window.setInterval(() => this.flushProgressive(tab, beforeCount, false), PROGRESSIVE_POLL_INTERVAL_MS);
      }
      let notAccepted = true;
      let queued = false;
      try {
        await tab.controllers.inputController.sendMessage({
          content: text,
          images: attachments,
          destination: 'main',
          editorContextOverride: null,
          browserContextOverride: null,
          canvasContextOverride: null,
          onQueued: () => { queued = true; },
        });
        // Claudian 2.3+ sendMessage() returns silently without starting a turn
        // when the tab isn't accepting intents or has no usable model - no
        // user message gets added. Say so instead of a generic "no reply".
        notAccepted = queued || tab.state.messages.length === beforeCount;
      } finally {
        if (progressiveTimer !== null) window.clearInterval(progressiveTimer);
        if (progressive && !notAccepted) {
          // Unverified-but-cheap safety margin: inputController.sendMessage()'s
          // promise is trusted to resolve only once the whole turn is done
          // (extractDispatchText has relied on that for non-progressive
          // replies since before /progressive existed, with no truncation
          // reports), but if Claudian has *any* async "commit the streaming
          // buffer to its final form" step that runs after that promise
          // resolves - the same category of race /listen originally had
          // with isStreaming - reading tab.state.messages at the instant the
          // promise resolves could catch the second-to-last version of the
          // final block, silently missing the last bit of text. A short
          // grace delay before the final read is a no-cost way to not care
          // whether that's true.
          await new Promise((resolve) => window.setTimeout(resolve, 250));
          // Computed here, before the final flush, so it can ride along on
          // the very last chunk instead of arriving as its own separate
          // WeChat message (flushProgressive appends it to the last line it
          // pushes this call). Final flush treats the very last block as
          // settled too (it can no longer still be growing - the turn is
          // over), so nothing produced right at the tail end between the
          // last poll tick and completion gets missed.
          // Same staleness concern as the non-progressive path below: right
          // after a /compact the meta usage numbers may not have caught up
          // yet, so skip the context-window line for a compact turn here too.
          const turnSoFar = tab.state.messages.length >= beforeCount ? tab.state.messages.slice(beforeCount) : tab.state.messages;
          const dispatchSoFar = this.extractDispatchText(turnSoFar, lang);
          const ctxLineForFlush = dispatchSoFar.compacted ? null : await this.contextWindowLine(tab.conversationId, lang);
          // `dispatchSoFar.empty` means the whole turn - not just this poll
          // tick - never produced any real narrative text (and it wasn't a
          // legitimate no-text /compact either). Previously this fell
          // through silently: flushProgressive had nothing to attach the
          // context-window line to, so it just sent that bare number on its
          // own, which reads exactly like a normal (if terse) reply - a
          // turn that genuinely failed partway (e.g. a stale/detached tab
          // reference, or the provider erroring after sendMessage() had
          // already resolved) looked identical to "worked fine, nothing
          // to say". Surface extractDispatchText's own "did this fail?"
          // warning here too so that silent-failure case is never mistaken
          // for success again.
          const suffixForFlush = dispatchSoFar.empty
            ? `${dispatchSoFar.text}${ctxLineForFlush ? `\n\n${ctxLineForFlush}` : ''}`
            : (ctxLineForFlush ?? undefined);
          pushedAnything = this.flushProgressive(tab, beforeCount, true, suffixForFlush);
        }
      }
      if (queued) return this.t('sendQueued', lang);
      if (notAccepted) return this.t('sendNotAccepted', lang);

      // Switched away *during* the send: the freshly-relocated `tab` above
      // still got mutated out from under this exact call while
      // sendMessage() was awaiting (the desktop switched conversations *in
      // that same tab* again, mid-flight) - the message already went to
      // inputController.sendMessage() on that object, so this can't be
      // prevented, only reported. Don't guess at a normal reply here (it
      // might be a stale/wrong-conversation context-window line) - instead
      // re-locate conversationIdAtQueueTime by id one more time, the same
      // /goto-style lookup used above: Claudian persists each conversation's
      // messages independently of which tab object currently has it open,
      // so this reliably finds (or, if closed, reopens straight from disk)
      // the real outcome, not just whatever's left of the original tab
      // reference. Only falls back to the plain "uncertain" notice if that
      // still comes up with no real reply text either.
      if (conversationIdAtQueueTime && tab.conversationId !== conversationIdAtQueueTime) {
        const resolved = await this.tryResolveSwitchedDuringSend(conversationIdAtQueueTime, lang);
        return resolved ?? this.t('conversationSwitchedDuringSend', lang);
      }

      // Only rebind data.conversationId / lastSeenMessageCount if nothing
      // else has claimed the "current conversation" slot while this send was
      // running (i.e. no /switch or /new happened meanwhile). If it *has*
      // changed, leave the current binding alone - some other conversation is
      // now live and this reply must not silently reattach to it.
      const stillCurrent = this.data.conversationId === conversationIdAtQueueTime;
      if (stillCurrent) {
        if (tab.conversationId && tab.conversationId !== this.data.conversationId) {
          this.data.conversationId = tab.conversationId;
        }
        // Keep checkForDesktopActivity's baseline in sync so it doesn't
        // re-report the turn this call itself just produced.
        this.data.lastSeenMessageCount = tab.state.messages.length;
        this.data.lastSeenConversationId = tab.conversationId;
        await this.saveData(this.data);
      }

      // `/compact` (and rewind) can *replace* tab.state.messages with a
      // shorter array instead of appending to it - see the shrink comment in
      // checkForDesktopActivity for the same phenomenon on the /listen path.
      // Slicing from the pre-send `beforeCount` against a now-shorter array
      // silently yields [] (JS slice doesn't error on an out-of-range
      // start), which would skip right past the context_compacted boundary
      // block and fall into the generic "no text" reply instead of the
      // intended "compacted successfully" one. If it shrank, we can't know
      // which of the remaining messages are "new" either, so just take the
      // whole (now-short) array - for a /compact turn that's exactly the
      // compact-boundary message we need extractDispatchText to see.
      const newMessages = tab.state.messages.length >= beforeCount
        ? tab.state.messages.slice(beforeCount)
        : tab.state.messages;
      const { text: reply, compacted } = this.extractDispatchText(newMessages, lang);
      // See the matching comment in checkForDesktopActivity: right after a
      // /compact, Claudian's conversation-meta usage numbers can still be the
      // pre-compact ones, so skip the context-window line rather than show a
      // stale/misleading size next to a "compaction succeeded" message.
      const ctxLine = compacted ? null : await this.contextWindowLine(tab.conversationId, lang);
      const body = ctxLine ? `${reply}\n\n${ctxLine}` : reply;

      if (progressive && pushedAnything) {
        // Every chunk (including the context-window line, appended to the
        // last one by flushProgressive) already went out individually as the
        // turn ran - repeating any of it here would duplicate everything the
        // user just saw arrive piece by piece.
        return '';
      }

      if (stillCurrent) return body;

      // The user switched to a different conversation (or started a new one)
      // while this turn was still running. The reply is still delivered -
      // dropping it would silently lose a turn that Claudian actually ran -
      // but tagged with which conversation and prompt it belongs to, since
      // by the time it arrives it's no longer obvious from context.
      const metas = await this.metaStore.readAll();
      const title = this.titleFor(tab.conversationId, metas);
      return this.t('switchedAwayTag', lang, title, text, body);
    } finally {
      this.sendingViaBridgeTabIds.delete(tab.id);
      this.progressiveCursors.delete(tab.id);
    }
  }

  /**
   * Pushes any newly-settled narrative-text chunks from `tab`'s messages
   * (from `beforeCount` onward, i.e. just this turn) to WeChat, advancing
   * this tab's progressiveCursors entry so nothing is ever pushed twice.
   *
   * A block is "settled" - safe to push - once something else is known to
   * come after it (a later block in the same message, or the message itself
   * is no longer the last one): Claudian streams text into the *last* block
   * of the *last* message in place, so that one specific block is the only
   * one that can still still be actively growing. `final=true` (passed once,
   * right after the turn's own sendMessage() promise resolves) means the
   * whole turn is over and even that last block can no longer change, so it
   * gets flushed too.
   *
   * Only `text` content blocks are pushed - same filter extractDispatchText()
   * uses for the normal (non-progressive) reply - tool_use/thinking/subagent
   * blocks stay silent. Each pushed chunk is tagged with the conversation
   * title if that conversation is no longer the one currently bound (the
   * user switched away mid-turn), same intent as switchedAwayTag but applied
   * per-chunk since chunks go out individually rather than as one reply.
   */
  /**
   * A message's content blocks, or - for providers/messages that never
   * populate `contentBlocks` - its plain `content` wrapped as a single
   * synthetic text block. Shared by flushProgressive() and
   * extractDispatchText(), which both need to walk "whatever blocks this
   * message actually has" and previously each reimplemented this same
   * fallback slightly differently.
   */
  private blocksOf(msg: ClaudianChatMessage): ContentBlock[] {
    if (msg.contentBlocks && msg.contentBlocks.length > 0) return msg.contentBlocks;
    return msg.content.trim() ? [{ type: 'text', content: msg.content }] : [];
  }

  private flushProgressive(tab: ClaudianTab, beforeCount: number, final: boolean, appendSuffix?: string): boolean {
    const cursor = this.progressiveCursors.get(tab.id);
    if (!cursor) return false;
    const messages = tab.state.messages.slice(beforeCount);
    // Collected locally first (not pushed to pendingPushes immediately) so
    // `appendSuffix` (the context-window line, on the final call) can be
    // glued onto the very last chunk instead of going out as its own
    // separate WeChat message.
    const chunksThisCall: string[] = [];

    // Best-effort tag: no time to await a fresh conversation-list read from a
    // setInterval tick, so this reuses whatever this.metaStore
    // last cached (refreshed at least once per /list, /switch, or turn-end),
    // falling back to the raw id if nothing's cached yet.
    const tag = tab.conversationId && tab.conversationId !== this.data.conversationId
      ? `[${this.metaStore.peekCached()?.find((m) => m.id === tab.conversationId)?.title ?? tab.conversationId}] `
      : '';

    for (let mi = cursor.pushedMessageCount; mi < messages.length; mi++) {
      const msg = messages[mi];
      const isLastMessage = mi === messages.length - 1;
      if (msg.role !== 'assistant') {
        cursor.pushedMessageCount = mi + 1;
        cursor.pushedBlocksInCurrent = 0;
        continue;
      }
      const blocks = this.blocksOf(msg);
      const settledCount = (isLastMessage && !final) ? Math.max(0, blocks.length - 1) : blocks.length;

      for (let bi = cursor.pushedBlocksInCurrent; bi < settledCount; bi++) {
        const block = blocks[bi];
        if (block.type === 'text') {
          const trimmed = block.content.trim();
          if (trimmed) chunksThisCall.push(`${tag}${trimmed}`);
        }
        cursor.pushedBlocksInCurrent = bi + 1;
      }

      if (isLastMessage && !final) break; // still the active message; may grow more blocks next tick
      cursor.pushedMessageCount = mi + 1;
      cursor.pushedBlocksInCurrent = 0;
    }

    if (appendSuffix) {
      if (chunksThisCall.length > 0) {
        chunksThisCall[chunksThisCall.length - 1] += `\n\n${appendSuffix}`;
      } else {
        // Nothing new to attach it to this call (e.g. the turn ended on a
        // tool call with no trailing narrative text) - send it on its own
        // rather than lose it.
        chunksThisCall.push(appendSuffix);
      }
    }

    if (chunksThisCall.length > 0) {
      this.pendingPushes.push(...chunksThisCall);
      cursor.everPushed = true;
    }
    return cursor.everPushed;
  }

  /**
   * Decide what actually gets sent to WeChat for one turn.
   *
   * Mirrors what community Claude-Code-to-WeChat channel bridges do: forward
   * only the assistant's narrative text, and drop tool_use/thinking/subagent
   * noise. A turn can contain several assistant messages (one per tool-use
   * round-trip); only the `text` content blocks across all of them are
   * user-facing, so those are concatenated in order.
   */
  private extractDispatchText(messages: ClaudianChatMessage[], lang: Lang): { text: string; compacted: boolean; empty: boolean } {
    const parts: string[] = [];
    let sawCompactBoundary = false;
    for (const msg of messages) {
      if (msg.role !== 'assistant') continue;
      for (const block of this.blocksOf(msg)) {
        if (block.type === 'context_compacted') {
          sawCompactBoundary = true;
          continue;
        }
        if (block.type !== 'text') continue;
        const trimmed = block.content.trim();
        if (trimmed) parts.push(trimmed);
      }
    }
    if (parts.length > 0) return { text: parts.join('\n\n'), compacted: sawCompactBoundary, empty: false };
    // /compact (and equivalents on other providers) legitimately produce no
    // narrative text on success - the only sign it happened is a
    // context_compacted boundary block. Without this check that success case
    // was indistinguishable from a genuinely empty/errored turn, and got the
    // scary "did this fail?" message below even though nothing went wrong.
    if (sawCompactBoundary) return { text: this.t('compactedNoText', lang), compacted: true, empty: false };
    // `empty: true` here (as opposed to non-progressive replies, which just
    // surface this text directly) also lets the progressive path
    // (sendChatMessage's finally block) tell "the turn genuinely produced
    // nothing" apart from "nothing new since the last progressive tick" -
    // see the comment there for why that distinction matters.
    return { text: this.t('noDispatchText', lang), compacted: false, empty: true };
  }

  // ---- outbound files/images: /files, /getfile, /send ----

  /**
   * Scans `messages` (normally just the most recent turn) for files
   * Claudian's own reply either linked to or actually touched via a tool
   * call, deduplicated by resolved absolute path. Two independent sources,
   * combined:
   *
   *  - Wikilinks/embeds (`[[x]]`, `![[x]]`) in narrative text - the same
   *    syntax Claudian's own renderer turns into a clickable "jump to this
   *    file" link, resolved the same way it does (Obsidian's public
   *    `metadataCache.getFirstLinkpathDest`).
   *  - `toolCalls[].input` on assistant messages (Write/Edit/Read/
   *    NotebookEdit and equivalents) - often the *only* signal for a file
   *    Claude actually generated, since a turn frequently never bothers to
   *    link back to a file it just wrote.
   *
   * Deliberately does not check the filesystem here (existence, size) -
   * that happens once, lazily, only for whichever candidate is actually
   * picked via /getfile (queueFileForSend) - so building this list never
   * does more I/O than a user ends up asking for.
   */
  private extractReferencedFiles(messages: ClaudianChatMessage[]): { display: string; absolutePath: string }[] {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return [];
    const base = adapter.getBasePath();

    const seen = new Set<string>();
    const results: { display: string; absolutePath: string }[] = [];
    const add = (absolutePath: string) => {
      if (seen.has(absolutePath)) return;
      seen.add(absolutePath);
      results.push({ display: path.relative(base, absolutePath) || path.basename(absolutePath), absolutePath });
    };

    for (const msg of messages) {
      if (msg.role !== 'assistant') continue;

      for (const block of msg.contentBlocks ?? []) {
        if (block.type !== 'text') continue;
        WIKILINK_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = WIKILINK_RE.exec(block.content))) {
          const linkpath = match[1].split(/[#^]/)[0].trim();
          if (!linkpath) continue;
          const dest = this.app.metadataCache.getFirstLinkpathDest(linkpath, '');
          if (dest) add(path.resolve(base, dest.path));
        }
      }

      for (const call of msg.toolCalls ?? []) {
        const input = call.input;
        if (!input || typeof input !== 'object') continue;
        for (const key of TOOL_INPUT_PATH_KEYS) {
          const value = input[key];
          if (typeof value === 'string' && value.trim()) {
            add(path.isAbsolute(value) ? value : path.resolve(base, value));
          }
        }
      }
    }
    return results;
  }

  /** `/files`: lists the files extractReferencedFiles() finds in the current tab's most recent completed turn. */
  private async listReferencedFiles(lang: Lang): Promise<string> {
    const tab = await this.getOrCreateWeChatTab();
    const messages = tab.state.messages;
    const userIndices = this.getUserMessageIndices(messages);
    if (userIndices.length === 0) return this.t('histEmpty', lang);

    const lastTurn = messages.slice(userIndices[userIndices.length - 1] + 1);
    const candidates = this.extractReferencedFiles(lastTurn);
    this.lastReferencedFiles = candidates;
    if (candidates.length === 0) return this.t('filesNone', lang);

    const lines: string[] = [this.t('filesHeader', lang)];
    candidates.forEach((c, i) => lines.push(`${i + 1}. ${c.display}`));
    lines.push(this.t('getfileUsage', lang));
    return lines.join('\n');
  }

  /** `/getfile <n[,n...]>`: queues one or more files from the last /files list. */
  private async handleGetFileCommand(text: string, lang: Lang): Promise<string> {
    const rest = text.replace(/^\/getfile\s*/i, '').trim();
    if (!rest) return this.t('getfileUsage', lang);
    if (this.lastReferencedFiles.length === 0) return this.t('getfileNeedsListFirst', lang);

    const indices = rest.split(',').map((s) => Number(s.trim())).filter((n) => Number.isInteger(n));
    if (indices.length === 0) return this.t('getfileUsage', lang);

    const results: string[] = [];
    for (const idx of indices) {
      const item = this.lastReferencedFiles[idx - 1];
      results.push(
        item
          ? await this.queueFileForSend(item.absolutePath, lang)
          : this.t('outOfRange', lang, this.lastReferencedFiles.length),
      );
    }
    return results.join('\n');
  }

  /** `/send <path>`: queues one explicit vault-relative path, no /files list involved. */
  private async handleSendCommand(relativePath: string, lang: Lang): Promise<string> {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) throw new Error(this.t('noTabManager', lang));
    const base = adapter.getBasePath();
    const resolved = path.resolve(base, relativePath);
    const normalizedBase = path.resolve(base);
    if (resolved !== normalizedBase && !resolved.startsWith(normalizedBase + path.sep)) {
      return this.t('pathOutsideVault', lang, relativePath);
    }
    return this.queueFileForSend(resolved, lang);
  }

  // ---- /schedule: local reminders pushed straight to WeChat ----
  // (logic itself lives in ScheduleManager - see this.scheduleManager)

  private classifyFileCategory(fileName: string): PendingFileItem['category'] {
    const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
    if (IMAGE_EXTENSIONS.has(ext)) return 'image';
    if (VIDEO_EXTENSIONS.has(ext)) return 'video';
    return 'file';
  }

  /** Shared by /send and /getfile: validates a resolved absolute path exists and isn't too large, then queues it. */
  private async queueFileForSend(absolutePath: string, lang: Lang): Promise<string> {
    let stat;
    try {
      stat = await fs.stat(absolutePath);
    } catch {
      return this.t('fileNotFound', lang, absolutePath);
    }
    if (!stat.isFile()) return this.t('fileNotFound', lang, absolutePath);
    const fileName = path.basename(absolutePath);
    if (stat.size > FILE_SEND_MAX_BYTES) {
      return this.t('fileTooLarge', lang, fileName, Math.round(stat.size / (1024 * 1024)));
    }
    this.pendingFiles.push({ absolutePath, fileName, category: this.classifyFileCategory(fileName) });
    return this.t('queuedForSend', lang, fileName);
  }

  /**
   * Serializes every tab lookup against getTabMutex - see that field's doc
   * comment for why. Chains onto the tail regardless of whether the previous
   * call threw, and always returns/propagates its *own* result independent
   * of that tail (same settle-agnostic-tail pattern as sendQueues in
   * sendChatMessageQueued).
   *
   * `conversationId` defaults to `this.data.conversationId` (the bridge's
   * currently-bound conversation - what most call sites want) when omitted;
   * pass one explicitly wherever a send needs to (re-)locate one *specific*
   * conversation's tab by id instead - see sendChatMessage and
   * tryResolveSwitchedDuringSend, which look up a snapshot taken before an
   * await, not necessarily the live "current" one. This is the same
   * id-based lookup /goto uses to jump to a conversation, reused here so a
   * stale/mutated tab-object reference is never trusted on its own.
   */
  private async getOrCreateWeChatTab(
    conversationId?: string | null, allowCreate = true, draftProvider?: ProviderId,
  ): Promise<ClaudianTab> {
    const target = conversationId === undefined ? this.data.conversationId : conversationId;
    const previous = this.getTabMutex.catch(() => {});
    const run = previous.then(() => this.resolveOrCreateTab(target, allowCreate, draftProvider));
    this.getTabMutex = run.catch(() => {});
    return run;
  }

  /**
   * The one place that resolves "which pane's view/tab manager owns (or
   * should own) `conversationId`'s tab" - previously reimplemented slightly
   * differently in resolveOrCreateTab, listClaudeCommands and
   * getAllTabsAcrossPanes, which made it easy for the panel-closed recovery
   * (ensureClaudianView) to end up applied in one of them but not the
   * others. Every caller that needs one specific conversation's tab manager
   * goes through this now.
   *
   * Searches every pane via Claudian's own findConversationAcrossViews when
   * available (dual-pane, 2.1.0+), falling back to ensureClaudianView's
   * single-view lookup - which also recovers a fully-closed Claudian panel
   * via ensureViewOpen - for `conversationId === null` (brand-new blank tab)
   * or on older Claudian builds that predate both dual-pane and
   * findConversationAcrossViews.
   */
  private async resolveViewAndTabManager(
    claudian: ClaudianPluginInstance,
    conversationId: string | null,
    lang: Lang,
  ): Promise<{ view: ClaudianView; tabManager: ClaudianTabManager; existingTab: ClaudianTab | null }> {
    if (conversationId) {
      const found = (claudian.views ?? claudian).findConversationAcrossViews?.(conversationId);
      const foundTabManager = found ? found.view.getTabManager?.() : null;
      if (found && foundTabManager) {
        const existingTab = foundTabManager.getTab?.(found.tabId) ?? null;
        if (existingTab) return { view: found.view, tabManager: foundTabManager, existingTab };
      }
    }

    const view = await this.ensureClaudianView(claudian);
    if (!view) throw new Error(this.t('noViewOpen', lang));
    const tabManager = view.getTabManager?.();
    if (!tabManager) throw new Error(this.t('noTabManager', lang));
    const existingTab = conversationId ? tabManager.getAllTabs().find((t) => t.conversationId === conversationId) ?? null : null;
    return { view, tabManager, existingTab };
  }

  /**
   * Finds the tab already open for `conversationId` (searching every pane,
   * Claudian 2.1.0+ dual-pane included), or reopens/creates it if none is
   * open right now. Claudian persists each conversation independently of
   * which tab object happens to have it open, so reopening by id always
   * reflects that conversation's real, current state - unlike holding onto
   * a tab reference across an await, which can get silently repurposed by
   * a desktop-side "New chat"/conversation switch happening in that same
   * tab object. `conversationId === null` means "brand-new blank tab", not
   * "look one up".
   */
  private async resolveOrCreateTab(
    conversationId: string | null, allowCreate = true, draftProvider?: ProviderId,
  ): Promise<ClaudianTab> {
    const claudian = this.getClaudianPlugin();
    const lang = this.getLangSafe();
    const { tabManager, existingTab } = await this.resolveViewAndTabManager(claudian, conversationId, lang);

    if (existingTab) {
      this.installInteractiveHooks(existingTab);
      return existingTab;
    }
    // Background callers (the desktop-activity poller) must never open,
    // create or activate tabs - doing so every tick is what kept stealing
    // focus from the user's input box and spawning fresh "new chat" tabs.
    if (!allowCreate) throw new Error('tab not open');

    // Claudian 2.3+ keeps restored-but-unopened tabs as cold identities that
    // getTab()/getAllTabs() skip. Creating another tab for the same
    // conversation would duplicate it; hydrate the existing one instead.
    if (conversationId) {
      for (const view of this.getClaudianViews(claudian)) {
        const tm = view.getTabManager?.();
        const cold = tm?.getTabIdentities?.().find((t) => t.conversationId === conversationId);
        if (tm && cold && tm.switchToTab) {
          await tm.switchToTab(cold.id);
          const hydrated = tm.getTab?.(cold.id);
          if (hydrated) {
            this.installInteractiveHooks(hydrated);
            return hydrated;
          }
        }
      }
    }

    // 打开特定已有关闭的会话，或者当 conversationId 为 null 时新建空白 Tab。
    // 针对空白 Tab：Claudian 2.x 的 createTab() 接受 { draftModel: string } 选项。
    // 显式传入目标 Provider 的 draftModel，能够直接指定新 Tab 的 Provider 与 Model，
    // 双保险杜绝 Claudian 内部任何残留的旧模型/旧 Provider 回退。
    let tab: ClaudianTab | null;
    if (conversationId) {
      tab = await tabManager.createTab(conversationId, undefined, { activate: false });
    } else {
      const reusable = this.lastBlankTabId ? tabManager.getTab?.(this.lastBlankTabId) ?? null : null;
      if (reusable && !reusable.conversationId && reusable.state.messages.length === 0) {
        this.installInteractiveHooks(reusable);
        return reusable;
      }
      const settings = claudian.settings ?? {};
      const targetProvider = draftProvider ?? this.data.providerId
        ?? (settings.lastSelectedChatModel?.providerId as ProviderId | undefined)
        ?? (settings.settingsProvider as ProviderId | undefined)
        ?? 'claude';
      const targetModel = this.resolveDefaultModelForProvider(targetProvider, settings);
      tab = await tabManager.createTab(undefined, undefined, {
        activate: false,
        providerId: targetProvider,
        ...(targetModel ? { draftModel: targetModel } : {}),
      });
      if (tab && !draftProvider && this.data.providerId && claudian.views && claudian.providerHost
        && tab.providerId !== this.data.providerId
        && !await this.selectDraftProvider(tab, this.data.providerId, settings)) {
        throw new Error(this.t('providerNoModel', lang, this.data.providerId));
      }
    }
    if (!tab) throw new Error(this.t('tabCreateFailed', this.getLangSafe()));
    if (!conversationId) this.lastBlankTabId = tab.id;
    this.installInteractiveHooks(tab);
    return tab;
  }

  /**
   * Replaces this tab's inputController.handleAskUserQuestion /
   * handleApprovalRequest with headless versions that push a WeChat
   * notification and resolve from /answer or /approve, instead of rendering
   * Claudian's inline DOM widgets (OA / the approval-inline widget) that
   * nobody is looking at for a bridge-driven tab.
   *
   * Re-patches (rather than a one-time idempotent no-op) on every call whose
   * `__wechatBridgeOwner` isn't *this* plugin instance. That matters because
   * `ic` (Claudian's own inputController) outlives a wechat-bridge plugin
   * reload - Claudian itself doesn't reload with it - so after a reload the
   * marker left by the previous instance is still sitting on the same live
   * object. Without re-patching, `ic.handleAskUserQuestion` would keep
   * calling the *old* instance's handler forever: it would still resolve
   * fine, but push into the old instance's (now-disconnected) AckQueue that
   * nothing reads anymore.
   *
   * Also adopts any request that's already in flight from that old instance
   * (see the `__wechatPendingInteractive` doc comment on PendingInteractive)
   * so a question/approval that fired right before a reload doesn't strand
   * Claudian's turn forever with no way to answer it and nothing visible in
   * either UI.
   *
   * Trade-off: once installed, this tab's native desktop UI no longer shows
   * its own inline question/approval widgets either - acceptable since this
   * tab exists specifically to be driven remotely from WeChat.
   */
  private installInteractiveHooks(tab: ClaudianTab): void {
    // Claudian 2.3.16+ routes prompts through controllers.inlinePrompts; older
    // builds through inputController.handle*. Same signatures either way.
    const ip = tab.controllers.inlinePrompts;
    if (ip && 'listPending' in ip && typeof ip.listPending === 'function'
      && typeof ip.subscribe === 'function' && typeof ip.answer === 'function') {
      if (this.observedInteractions.has(ip)) {
        this.syncClaudianInteraction(tab, ip);
      } else {
        this.observedInteractions.add(ip);
        this.register(ip.subscribe(() => this.syncClaudianInteraction(tab, ip)));
      }
      return;
    }
    const modern = ip && 'requestApproval' in ip && typeof ip.requestApproval === 'function';
    const ic = (modern ? ip : tab.controllers.inputController) as WeChatPatchedInputController | null;
    if (!ic) return;
    const askKey = modern ? 'askUserQuestion' : 'handleAskUserQuestion';
    const approvalKey = modern ? 'requestApproval' : 'handleApprovalRequest';

    if (ic.__wechatPendingInteractive && ic.__wechatPendingInteractive !== this.pendingInteractive) {
      this.pendingInteractive = ic.__wechatPendingInteractive;
      const lang = this.getLangSafe();
      this.pendingPushes.push(`${this.t('reconnectedPendingPrefix', lang)}
${ic.__wechatPendingInteractive.promptText}`);
    }

    // Capture the true native handlers exactly once, ever, the first time we
    // ever see this object - i.e. before it's been patched by any instance.
    // Must happen before the owner check below (which short-circuits on every
    // call after the first patch), otherwise a post-reload re-patch would
    // capture the *previous* instance's headless wrapper as "native".
    if (!ic.__wechatOriginalHandleAskUserQuestion && ic[askKey]) {
      ic.__wechatOriginalHandleAskUserQuestion = ic[askKey].bind(ic);
      ic.__wechatOriginalHandleApprovalRequest = ic[approvalKey]?.bind(ic);
      ic.__wechatDismiss = (modern ? ic.dismiss : ic.dismissProviderInteraction)?.bind(ic);
      ic.__wechatOriginalUpdateAsyncQuestion = ic.updateAsyncQuestion?.bind(ic);
    }

    if (ic.__wechatBridgeOwner === this) return;
    ic.__wechatBridgeOwner = this;
    ic[askKey] = async (interactionId: string, input: any, signal?: AbortSignal) =>
      this.handleAskUserQuestionHeadless(tab, ic, interactionId, input, signal);
    ic[approvalKey] = async (interactionId: string, toolName: string, input: any, description: string, opts: any, signal?: AbortSignal) =>
      this.handleApprovalRequestHeadless(tab, ic, interactionId, toolName, input, description, opts, signal);
    if (ic.__wechatOriginalUpdateAsyncQuestion) {
      ic.updateAsyncQuestion = (tool: any) => {
        ic.__wechatOriginalUpdateAsyncQuestion!(tool);
        void this.relayAsyncQuestion(tab, ic, tool);
      };
    }
  }

  private questionPrompt(questions: ParsedQuestion[], lang: Lang): string {
    const lines: string[] = [this.t('askUserQuestionHeader', lang)];
    questions.forEach((q, qi) => {
      lines.push(`\n${questions.length > 1 ? `[${qi + 1}] ` : ''}${q.question}`);
      q.options.forEach((o, oi) => lines.push(`  ${oi + 1}. ${o.label}`));
    });
    lines.push('\n' + this.t(questions.length > 1 ? 'askUserQuestionUsageMulti' : 'askUserQuestionUsageSingle', lang));
    return lines.join('\n');
  }

  private syncClaudianInteraction(tab: ClaudianTab, controller: ClaudianSessionInteractions): void {
    const requests = controller.listPending();
    const current = this.pendingInteractive;
    const lang = this.getLangSafe();
    if (current?.native?.controller === controller) {
      if (requests.some(({ interactionId }) => interactionId === current.native?.id)) return;
      this.clearPendingInteractive(current);
      if (!current.submitting) this.pendingPushes.push(this.t('answeredOnDesktop', lang));
    }
    if (this.pendingInteractive) return;
    const isBound = tab.conversationId && tab.conversationId === this.data.conversationId;
    if (!isBound && !this.sendingViaBridgeTabIds.has(tab.id)) return;

    const request = requests.find(({ questions }) => questions.length > 0 && questions.every((q) => !q.isSecret));
    if (!request) return;
    const id = request.interactionId;
    const native = { controller, id };
    if (request.kind === 'question') {
      const questions = request.questions.map((q) => ({
        key: q.id ?? q.question, question: q.question, header: q.header,
        options: q.options, multiSelect: q.multiSelect, allowCustom: q.isOther,
      }));
      this.pendingInteractive = {
        kind: 'question', tabId: tab.id, native, questions, selections: new Map(),
        promptText: this.questionPrompt(questions, lang),
        resolve: (value) => value === null ? controller.dismiss(id) : controller.answer(id, value),
      };
    } else {
      const question = request.questions[0];
      const title = request.toolName || question.question;
      const options = question.options;
      const description = request.description || request.decisionReason || question.question;
      const choices = options.map((option, i) => `  ${i + 1}. ${option.label}`).join('\n');
      this.pendingInteractive = {
        kind: 'approval', tabId: tab.id, native, title, options,
        promptText: `${this.t('approvalHeader', lang, title, description)}\n${this.t('approvalOptions', lang)}\n${choices}`,
        resolve: (decision) => {
          if (decision === 'cancel') return controller.dismiss(id);
          const option = typeof decision === 'string'
            ? options.find((entry) => entry.decision === decision)
            : options.find((entry) => entry.value === decision.value);
          if (!option) throw new Error(this.t('approvalOptionUnavailable', lang));
          return controller.answer(id, { [question.id ?? question.question]: option.value });
        },
      };
    }
    this.pendingPushes.push(this.pendingInteractive.promptText);
  }

  /**
   * Async questions (`replyMode: "user-message"`, e.g. Codex request_user_input_async)
   * skip askUserQuestion: Claudian shows its own panel and answers through
   * asyncDelivery. Mirror that panel to WeChat and submit the same way its onSubmit does.
   */
  private async relayAsyncQuestion(tab: ClaudianTab, ic: WeChatPatchedInputController, tool: any): Promise<void> {
    const key = `async-question:${tool?.id}`;
    const entry = ic.pending?.get(key);
    const aq = entry?.asyncQuestion;
    if (!aq || aq.__wechatRelayed) return;
    aq.__wechatRelayed = true;
    const signal: AbortSignal = aq.abort.signal;
    // The desktop panel stays live; when it is answered or expires, dismiss aborts this signal.
    const shim = {
      __wechatOriginalHandleAskUserQuestion: () => new Promise<null>((r) => signal.addEventListener('abort', () => r(null), { once: true })),
    } as unknown as WeChatPatchedInputController;
    const answers = await this.handleAskUserQuestionHeadless(tab, shim, key, tool.input, signal);
    if (!answers || signal.aborted) return;
    try {
      await ic.asyncDelivery.answer(aq.tool, answers, signal);
      if (!signal.aborted) aq.tool.resolvedAnswers = answers;
    } catch (e) {
      this.pendingPushes.push(String((e as Error)?.message ?? e));
    }
    ic.dismiss?.(key);
  }

  /**
   * Headless stand-in for Claudian's inline AskUserQuestion widget (OA class
   * in main.js). Normalizes the raw tool_use `questions` array the same way
   * OA.parseQuestions() does, pushes a WeChat notification, and resolves once
   * /answer has collected an answer for every question - matching the result
   * shape OA's own submit path builds: `{[question.id ?? question.question]: value | value[]}`.
   */
  private async handleAskUserQuestionHeadless(tab: ClaudianTab, ic: WeChatPatchedInputController, interactionId: string, input: any, signal?: AbortSignal): Promise<Record<string, string | string[]> | null> {
    const rawQuestions = Array.isArray(input?.questions) ? input.questions : [];
    const questions: ParsedQuestion[] = rawQuestions
      // Same filter as Claudian's own parseQuestions(): options, or a freeform-only `isOther` question.
      .filter((q: any) => q && typeof q === 'object' && typeof q.question === 'string' && ((Array.isArray(q.options) && q.options.length > 0) || q.isOther === true))
      .map((q: any, i: number) => ({
        key: typeof q.id === 'string' ? q.id : q.question,
        question: q.question,
        header: typeof q.header === 'string' ? q.header.slice(0, 12) : `Q${i + 1}`,
        multiSelect: q.multiSelect === true,
        options: ((q.options ?? []) as any[]).map((o) => {
          if (o && typeof o === 'object') {
            const label = typeof o.label === 'string' ? o.label : typeof o.value === 'string' ? o.value : typeof o.text === 'string' ? o.text : typeof o.name === 'string' ? o.name : 'Option';
            const value = typeof o.value === 'string' ? o.value : typeof o.id === 'string' ? o.id : label;
            return { label: String(label), value: String(value) };
          }
          return { label: String(o), value: String(o) };
        }),
      }));

    // Nothing we can render, or a secret (password/token) we must not route
    // through WeChat's servers: leave it to Claudian's own desktop widget.
    if (questions.length === 0 || rawQuestions.some((q: any) => q?.isSecret === true)) {
      return ic.__wechatOriginalHandleAskUserQuestion?.(interactionId, input, signal) ?? null;
    }

    const lang = this.getLangSafe();
    const promptText = this.questionPrompt(questions, lang);

    let pending: Extract<PendingInteractive, { kind: 'question' }> | null = null;
    let settled = false;

    const wechatPromise = new Promise<Record<string, string | string[]> | null>((resolve) => {
      pending = {
        kind: 'question', tabId: tab.id, questions, selections: new Map(), promptText, sourceIc: ic,
        resolve: (value) => { settled = true; ic.__wechatDismiss?.(interactionId); resolve(value); },
      };
      this.pendingInteractive = pending;
      ic.__wechatPendingInteractive = pending;
      this.pendingPushes.push(promptText);
    });

    // Also drive Claudian's own native inline widget in parallel: a user
    // sitting at the desktop right now should still see and be able to
    // answer the question there, instead of finding the UI apparently
    // frozen just because this tab is also WeChat-bound. Whichever side
    // answers first wins; the other is cleaned up.
    const nativeHandler = ic.__wechatOriginalHandleAskUserQuestion;
    const nativePromise: Promise<Record<string, string | string[]> | null> = nativeHandler
      ? Promise.resolve(nativeHandler(interactionId, input, signal)).then((value) => {
          if (!settled && pending) {
            settled = true;
            this.clearPendingInteractive(pending);
            if (!signal?.aborted) this.pendingPushes.push(this.t('answeredOnDesktop', lang));
          }
          return value;
        }).catch(() => null)
      : new Promise<Record<string, string | string[]> | null>(() => {}); // no native handler available - never resolves, WeChat side is the only path

    return Promise.race([wechatPromise, nativePromise]);
  }

  /** Headless stand-in for Claudian's inline command/file/permission approval widget. */
  private async handleApprovalRequestHeadless(
    tab: ClaudianTab,
    ic: WeChatPatchedInputController,
    interactionId: string,
    toolName: string,
    input: any,
    description: string,
    opts: any,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    const lang = this.getLangSafe();
    const title = toolName;
    const desc = typeof input?.command === 'string'
      ? input.command
      : String(description || opts?.decisionReason || toolName);
    // Provider-specific choices (Codex/ACP etc.) - same list the desktop widget renders.
    const options: { label: string; value: string; decision?: ApprovalDecision }[] = Array.isArray(opts?.decisionOptions) ? opts.decisionOptions : [];
    const promptText = this.t('approvalHeader', lang, title, desc)
      + (options.length ? `\n${this.t('approvalOptions', lang)}\n${options.map((o, i) => `  ${i + 1}. ${o.label}`).join('\n')}` : '');
    let pending: Extract<PendingInteractive, { kind: 'approval' }> | null = null;
    let settled = false;

    const wechatPromise = new Promise<ApprovalDecision>((resolve) => {
      pending = {
        kind: 'approval', tabId: tab.id, title, promptText, sourceIc: ic, options,
        resolve: (value) => { settled = true; ic.__wechatDismiss?.(interactionId); resolve(value); },
      };
      this.pendingInteractive = pending;
      ic.__wechatPendingInteractive = pending;
      this.pendingPushes.push(promptText);
    });

    // See handleAskUserQuestionHeadless: also drive the native approval
    // widget in parallel so a desktop user isn't stuck looking at nothing.
    const nativeHandler = ic.__wechatOriginalHandleApprovalRequest;
    const nativePromise: Promise<ApprovalDecision> = nativeHandler
      ? Promise.resolve(nativeHandler(interactionId, toolName, input, description, opts, signal)).then((value) => {
          if (!settled && pending) {
            settled = true;
            this.clearPendingInteractive(pending);
            if (!signal?.aborted) this.pendingPushes.push(this.t('answeredOnDesktop', lang));
          }
          return value;
        }).catch(() => 'cancel' as const)
      : new Promise<ApprovalDecision>(() => {});

    return Promise.race([wechatPromise, nativePromise]);
  }

  /**
   * Splits a multi-question /answer's argument text into one {qIndex,
   * selectionText} pair per question it addresses.
   *
   * Motivated by a real ClawBot report: a user meaning "question 1 -> option
   * 2, question 2 -> option 2" typed `/answer 1 2，2 2` (note the full-width
   * "，" - easy to end up with from a phone IME, and previously invisible to
   * this parser, which only split on ASCII ","). The old single-match
   * `^(\d+)\s+(.+)$` treated everything after the first number as one
   * question's freeform answer, silently swallowing the second question
   * entirely.
   *
   * Splits on any of `,` `，` `;` `；` (ASCII/full-width comma or semicolon),
   * then only starts a *new* pair when a chunk begins with `<digits><space>`
   * - a chunk that doesn't (e.g. the "3" in a multi-select answer like
   * `1 2,3`) is folded back into the previous pair's selection text instead,
   * so a single question's comma-separated option list (`/answer 1 2,3`)
   * still works exactly as before. A leading chunk that never matches (no
   * pair open yet) is dropped rather than throwing - the caller reports
   * "usage" if nothing parsed at all.
   */
  private splitAnswerPairs(rest: string): { qIndex: number; selectionText: string }[] {
    const pairs: { qIndex: number; selectionText: string }[] = [];
    for (const raw of rest.split(/[,，;；]/)) {
      const chunk = raw.trim();
      if (!chunk) continue;
      const m = chunk.match(/^(\d+)\s+(\S.*)$/);
      if (m) {
        pairs.push({ qIndex: Number(m[1]) - 1, selectionText: m[2] });
      } else if (pairs.length > 0) {
        pairs[pairs.length - 1].selectionText += `,${chunk}`;
      }
    }
    return pairs;
  }

  /** Applies one {qIndex, selectionText} pair to `pending`'s in-progress selections. Returns an error string, or null on success. */
  private applyAnswerPair(
    pending: Extract<PendingInteractive, { kind: 'question' }>,
    qIndex: number,
    selectionText: string,
    lang: Lang,
  ): string | null {
    const q = pending.questions[qIndex];
    if (!q) return this.t('outOfRange', lang, pending.questions.length);

    const set = new Set(pending.selections.get(qIndex));
    const parts = selectionText.split(',').map((s) => s.trim()).filter(Boolean);
    const allNumeric = parts.length > 0 && parts.every((p) => /^\d+$/.test(p));
    if (allNumeric && q.options.length) {
      if ((!q.multiSelect && parts.length > 1) || parts.some((p) => !q.options[Number(p) - 1])) {
        return this.t('answerOptionUnavailable', lang);
      }
      if (!q.multiSelect) set.clear();
      for (const p of parts) {
        const opt = q.options[Number(p) - 1];
        if (opt) set.add(opt.value);
      }
    } else {
      // Freeform text answer (e.g. for an "other" option Claude offered, or
      // just typing the option's label instead of its number).
      const selection = selectionText.trim();
      const matched = q.options.find((o) => o.value === selection || o.label.toLowerCase() === selection.toLowerCase());
      if (!matched && q.allowCustom === false) return this.t('answerOptionUnavailable', lang);
      set.clear();
      set.add(matched ? matched.value : selection);
    }
    pending.selections.set(qIndex, set);
    return null;
  }

  /**
   * Clears `this.pendingInteractive` and, if it's still the same request,
   * the matching `__wechatPendingInteractive` marker on its source
   * inputController too - otherwise that marker would look like an
   * orphaned-by-reload request forever and installInteractiveHooks would
   * keep re-adopting (and re-pushing to WeChat) a request that's actually
   * already been resolved.
   */
  private clearPendingInteractive(pending: PendingInteractive): void {
    if (this.pendingInteractive === pending) this.pendingInteractive = null;
    if (pending.sourceIc?.__wechatPendingInteractive === pending) pending.sourceIc.__wechatPendingInteractive = undefined;
  }

  private async submitInteractive(pending: PendingInteractive, submit: () => void | Promise<void>): Promise<void> {
    pending.submitting = true;
    try {
      await submit();
      this.clearPendingInteractive(pending);
    } finally {
      pending.submitting = false;
    }
  }

  /** Handles `/answer ...`, resolving whatever handleAskUserQuestionHeadless() is currently waiting on. */
  private async handleAnswerCommand(text: string, lang: Lang): Promise<string> {
    const pending = this.pendingInteractive;
    if (!pending || pending.kind !== 'question') return this.t('noPendingQuestion', lang);
    if (pending.submitting) return this.t('interactionSubmitting', lang);

    const rest = text.replace(/^\/answer\s*/i, '').trim();
    if (/^cancel$/i.test(rest)) {
      await this.submitInteractive(pending, () => pending.resolve(null));
      return this.t('questionCancelled', lang);
    }
    if (!rest) return this.t('answerUsage', lang);

    if (pending.questions.length > 1) {
      // Accepts either one "N answer" pair, or several separated by a comma/
      // semicolon (ASCII or full-width) - see splitAnswerPairs() for why.
      const pairs = this.splitAnswerPairs(rest);
      if (pairs.length === 0) return this.t('answerUsageMulti', lang);
      for (const { qIndex, selectionText } of pairs) {
        const err = this.applyAnswerPair(pending, qIndex, selectionText, lang);
        if (err) return err;
      }
    } else {
      const err = this.applyAnswerPair(pending, 0, rest, lang);
      if (err) return err;
    }

    if (pending.selections.size >= pending.questions.length) {
      const result: Record<string, string | string[]> = Object.create(null);
      pending.questions.forEach((qq, i) => {
        const sel = pending.selections.get(i);
        if (!sel || sel.size === 0) return;
        result[qq.key] = qq.multiSelect ? Array.from(sel) : Array.from(sel)[0];
      });
      await this.submitInteractive(pending, () => pending.resolve(result));
      return this.t('questionAnswered', lang);
    }
    return this.t('questionPartial', lang, pending.selections.size, pending.questions.length);
  }

  /**
   * Handles `/esc`: interrupts whichever turn(s) this bridge itself set in
   * flight (tab ids currently in sendingViaBridgeTabIds - the same guard
   * checkForDesktopActivity uses), by calling the tab's own cancelStreaming(),
   * the same call the desktop UI's Stop button/Escape key makes. Does not try
   * to synthesize or return the partial reply itself - the in-flight
   * sendChatMessage() call for that tab resolves normally once the turn
   * actually stops (same as it would on natural completion) and delivers
   * whatever text had streamed in by then through its own existing reply
   * path, including progressive chunks already pushed.
   */
  private async handleEscCommand(lang: Lang): Promise<string> {
    if (this.sendingViaBridgeTabIds.size === 0) {
      return this.t('escNothingToInterrupt', lang);
    }
    const allTabs = await this.getAllTabsAcrossPanes(lang);
    let interrupted = false;
    for (const tabId of this.sendingViaBridgeTabIds) {
      const tab = allTabs.find((t) => t.id === tabId);
      const controller = tab?.controllers.inputController;
      const interrupt = controller?.interruptForSessionMessage ?? controller?.cancelStreaming;
      if (tab?.state.isStreaming && controller && interrupt) {
        interrupt.call(controller);
        interrupted = true;
      }
    }
    return this.t(interrupted ? 'escInterrupted' : 'escNothingToInterrupt', lang);
  }

  /**
   * Every tab, across every pane's tab manager (dual-pane, 2.1.0+) -
   * collecting only getAllViews()[0]'s tabs would silently miss a tab that's
   * genuinely open in another pane. A genuinely different query shape from
   * resolveViewAndTabManager (that one resolves *one* conversation's tab;
   * this one enumerates *every* tab in *every* pane), so it isn't folded
   * into that helper - but it shares the same panel-closed recovery via
   * ensureClaudianView, so /esc still works with the Claudian panel closed
   * instead of only when at least one pane happens to be open. Shared by
   * /esc and the mid-send conversation-switch auto-resolution below.
   */
  private async getAllTabsAcrossPanes(lang: Lang): Promise<ClaudianTab[]> {
    const claudian = this.getClaudianPlugin();
    const views = this.getClaudianViews(claudian);
    if (views.length > 0) {
      const tabManagers = views.map((v) => v.getTabManager?.()).filter((tm): tm is ClaudianTabManager => !!tm);
      if (tabManagers.length === 0) throw new Error(this.t('noTabManager', lang));
      return tabManagers.flatMap((tm) => tm.getAllTabs());
    }
    const view = await this.ensureClaudianView(claudian);
    const tabManager = view?.getTabManager?.();
    if (!tabManager) throw new Error(this.t('noTabManager', lang));
    return tabManager.getAllTabs();
  }

  /**
   * Called only when a bridge-driven send finds tab.conversationId no
   * longer matches what it was sent to (the desktop switched conversations
   * in the same tab mid-send, again, even after sendChatMessage already
   * re-located the tab by id right before sending - see there). Tries to
   * automatically determine the real outcome instead of just telling the
   * user to go check manually: re-locates conversationId by id one more
   * time (the same /goto-style lookup, via getOrCreateWeChatTab -
   * not a raw pane search), which reflects that conversation's real state
   * whether or not any tab happened to still be open for it, and reads its
   * actual latest turn straight off it. Returns null - meaning "still can't
   * tell, fall back to the plain uncertain notice" - only when that lookup
   * itself fails, or the turn genuinely has no reply text yet (still
   * running, or truly failed).
   */
  private async tryResolveSwitchedDuringSend(conversationId: string, lang: Lang): Promise<string | null> {
    let originalTab: ClaudianTab;
    try {
      originalTab = await this.getOrCreateWeChatTab(conversationId);
    } catch {
      return null;
    }
    if (originalTab.state.isStreaming) return null;

    const messages = originalTab.state.messages;
    const userIndices = this.getUserMessageIndices(messages);
    if (userIndices.length === 0) return null;
    const turnMessages = messages.slice(userIndices[userIndices.length - 1] + 1);
    const { text: reply, compacted, empty } = this.extractDispatchText(turnMessages, lang);
    if (empty || !reply.trim()) return null;

    const metas = await this.metaStore.readAll();
    const title = this.titleFor(conversationId, metas);
    const ctxLine = compacted ? null : await this.contextWindowLine(conversationId, lang);
    const body = ctxLine ? `${reply}\n\n${ctxLine}` : reply;
    return this.t('conversationSwitchedDuringSendResolved', lang, title, body);
  }

  /** Handles `/approve accept|always|deny|cancel`, resolving handleApprovalRequestHeadless(). */
  private async handleApproveCommand(text: string, lang: Lang): Promise<string> {
    const pending = this.pendingInteractive;
    if (!pending || pending.kind !== 'approval') return this.t('noPendingApproval', lang);
    if (pending.submitting) return this.t('interactionSubmitting', lang);
    const n = text.match(/^\/approve\s+(\d+)\s*$/i);
    const opt = n ? pending.options?.[Number(n[1]) - 1] : undefined;
    if (opt) {
      // Same mapping as Claudian's widget: a known decision, else the raw option.
      const decision = !pending.native && opt.decision ? opt.decision : { type: 'select-option' as const, value: opt.value };
      await this.submitInteractive(pending, () => pending.resolve(decision));
      return this.t('approvalResolved', lang, opt.label);
    }
    const m = text.match(/^\/approve\s+(accept|always|deny|cancel)\s*$/i);
    if (!m) return this.t('approveUsage', lang);
    const word = m[1].toLowerCase();
    const decision: ApprovalDecision = word === 'accept' ? 'allow' : word === 'always' ? 'allow-always' : word === 'deny' ? 'deny' : 'cancel';
    if (pending.native && decision !== 'cancel' && !pending.options?.some((option) => option.decision === decision)) {
      return this.t('approvalOptionUnavailable', lang);
    }
    await this.submitInteractive(pending, () => pending.resolve(decision));
    return this.t('approvalResolved', lang, decision);
  }

  private getClaudianViews(claudian: ClaudianPluginInstance): ClaudianView[] {
    return (claudian.views ?? claudian).getAllViews?.()
      ?? this.app.workspace.getLeavesOfType(VIEW_TYPE_CLAUDIAN).map(({ view }) => view as unknown as ClaudianView);
  }

  /**
   * The one place that's allowed to *open* Claudian's panel rather than just
   * looking for an already-open one - every other view lookup in this file
   * (getClaudianViews, getView) only sees leaves
   * already attached to the workspace, so if the user closed the Claudian
   * panel entirely (not just switched to another tab), those all come back
   * null and every WeChat command used to fail with "no view open" even
   * though Claudian itself was still running fine unattended. Calling
   * Claudian's own ensureViewOpen() recovers exactly the way its ribbon
   * icon/"Open chat view" command would (see the interface doc comment).
   * Kept as a last-resort fallback, not the first lookup, since it briefly
   * steals workspace focus to the Claudian pane - only worth paying that
   * cost when nothing usable is already open.
   */
  private async ensureClaudianView(claudian: ClaudianPluginInstance): Promise<ClaudianView | null> {
    const views = claudian.views ?? claudian;
    const existing = this.getClaudianViews(claudian).find((view) => view.getTabManager?.());
    if (existing) return existing;
    try {
      if (claudian.ensureViewOpen) return (await claudian.ensureViewOpen()) ?? null;
      await views.activateView?.();
      return views.getView?.() ?? null;
    } catch {
      return null;
    }
  }

  private getClaudianPlugin(): ClaudianPluginInstance {
    const plugin = (this.app as any).plugins?.plugins?.[CLAUDIAN_PLUGIN_ID];
    if (!plugin) throw new Error(this.t('pluginNotEnabled', 'en', CLAUDIAN_PLUGIN_ID));
    return plugin as ClaudianPluginInstance;
  }
}
