import type { AeSourceInfo } from "../util/errors.js";
import { AeBusyError, AeError, BridgeAuthError, BridgeResetError, BridgeTimeoutError, BridgeUnreachableError, EVAL_REFUSED_CODE, evalRefusedText, isResetError, isTimeoutError, isUnsentError, type BusyEvidence } from "../util/errors.js";
import { logger } from "../util/logger.js";
import { authHeaders, DEFAULT_PORT, discoverPort, locatePanel, panelToken, pinnedPort, portCandidates, type LocateResult, type PanelHealth } from "./discovery.js";
import { displayOp } from "../util/opNames.js";

interface OpResultOk { ok: true; result: unknown; }
interface OpResultErr { ok: false; error: string; code?: string; stack?: string; line?: number; source?: AeSourceInfo; }
type OpResult = OpResultOk | OpResultErr;

/** Long enough that a normal op never trips it; short enough to be a signal. */
const DEFAULT_OP_TIMEOUT_MS = 120_000;

/**
 * Ops whose slowness is expected rather than a symptom.
 *
 * `screenshot_*` is the load-bearing case: `saveFrameToPng` is asynchronous, so
 * the panel itself waits up to 120s for the PNG to appear on disk (see
 * `waitForPngFile` in the panel's client). With the same 120s here, the server
 * gave up at the exact moment the panel might still have succeeded — a cold 4K
 * render was measured taking over 15s and the ceiling is far higher. The
 * server's limit has to sit *above* the panel's, not on it.
 *
 * `run_jsx` and `run_batch` are here because their duration is chosen by the
 * caller, not by us. `place_audio_cues` for the same reason — one call can
 * import dozens of files and build a layer for each, all synchronously.
 * `purge_unused_footage` because its duration is chosen by the project: one
 * `usedIn` per footage item, over a bin that reached 1,863 orphaned solids
 * before the op existed (issue #83). `_render_prepare` and `_render_save` because
 * the second saves the project, and a large .aep takes as long to save as the
 * project makes it — render_queue cannot report a render it never started.
 * `_continue_job` because it is one chunk of a run_batch the server drives
 * (issue #220): 25 ops of the caller's choosing, `run_jsx` steps included, and
 * a chunk that times out stops the batch.
 */
const SLOW_OPS = new Set([
  "run_batch", "_continue_job", "run_jsx", "screenshot_frame", "screenshot_layer", "export_mogrt",
  "import_footage", "place_audio_cues", "purge_unused_footage", "_render_prepare", "_render_save",
  // run_jsx under its internal name (issue #220, stage 6): the same script, the same limit.
  "_run_jsx",
]);
const SLOW_OP_TIMEOUT_MS = 300_000;

/**
 * `AE_MCP_OP_TIMEOUT_MS` overrides the limit for *every* op, slow ones included.
 * One number with no exceptions is the only version a user can reason about
 * when they are raising it because something of theirs times out.
 */
export function opTimeoutMs(op?: string): number {
  const raw = process.env.AE_MCP_OP_TIMEOUT_MS?.trim();
  if (raw) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
    logger.warn(`Ignoring AE_MCP_OP_TIMEOUT_MS=${raw} — expected a positive number of milliseconds.`);
  }
  return op && SLOW_OPS.has(op) ? SLOW_OP_TIMEOUT_MS : DEFAULT_OP_TIMEOUT_MS;
}

/** Liveness probe only, so it stays short whatever the op timeout is set to. */
const HEALTH_TIMEOUT_MS = 2000;

/**
 * The busy re-check made before sending anything while an earlier call has
 * timed out unanswered (see `refuseWhileStuck`). Shorter than the gate's probe:
 * it is paid by a call that is about to be refused or sent, and a free panel
 * answers /health in milliseconds.
 */
export const BUSY_PROBE_MS = 1500;
/** A /health that went unanswered this recently already says After Effects is busy. */
const RECENT_SILENCE_MS = 2500;
/**
 * A script the panel says it started more than this after the stuck call gave
 * up, under a different op name, is taken for other work: the stuck call was
 * either run before it or dropped by the panel (its request closed, or its
 * timeout passed while it was queued). One with the same name may be the
 * stuck call itself, received late, so it never counts. `evalBusy.ms` is a
 * duration, so only the reading here depends on this clock. Margin for the
 * two reads.
 */
const STARTED_AFTER_MARGIN_MS = 250;

/** Told when the client moves to a different port. May be async; awaited, bounded. */
export type PortChangeListener = (next: number, previous: number) => void | Promise<void>;

/** How long a port-change listener gets to settle before the retried op goes out. */
const LISTENER_SETTLE_MS = 750;

/**
 * `timeoutMs` is the op timeout of the session that *issued* the call. The
 * front desk (issue #223) forwards other sessions' calls, and each of those
 * sessions may have its own `AE_MCP_OP_TIMEOUT_MS`; the one that applies is
 * theirs, not the desk's.
 */
export interface RunOpOptions {
  timeoutMs?: number;
  /**
   * Asked immediately before a re-post after a refusal (the port search below
   * can take seconds). Throwing stops the re-post: the front desk uses it to
   * re-check, at the last moment, that the caller still wants the call.
   */
  beforeRetry?: () => void;
}

export interface HttpClientOptions {
  /**
   * Where to look when the cached port refuses. Defaults to `portCandidates()`;
   * a test hands in its own list so nothing real on the machine is ever asked.
   */
  candidates?: () => number[];
  /** Test seam for the busy guard's clock. */
  now?: () => number;
}

/** A call this client sent that timed out and has had no answer since. */
interface Stuck { op: string; sentAt: number; timedOutAt: number; limitMs: number; }

/**
 * One line appended to the unreachable message when a refusal was followed by
 * a search that found nothing better. Names what was asked so the reader is
 * not left assuming the server only ever looked at one port — and says which
 * one, if any, is there and merely busy, since that changes the next move.
 */
function probeSummary(located: LocateResult): string {
  if (located.probed.length === 0) return "";
  const busy = located.probed.find((p) => p.status === "busy");
  const parts = located.probed.map((p) => p.detail);
  const head = `Also looked for the panel on port${located.probed.length > 1 ? "s" : ""} ${located.probed.map((p) => p.port).join(", ")}: ${parts.join("; ")}.`;
  const pinned = pinnedPort();
  // A pin is deliberate, so it is never walked past — but the reader has to be
  // told that it is the pin, and only the pin, that kept the search to one port.
  const pin =
    pinned !== null
      ? ` AE_MCP_PORT pins this server to port ${pinned}, so no other port was tried; unset it (or point it at the port check_setup reports) to let the server look at ${DEFAULT_PORT} and the port file.`
      : "";
  return busy
    ? `${head} A listener on port ${busy.port} may be the panel with After Effects busy; the next call looks again.${pin}`
    : `${head}${pin}`;
}

export class HttpClient {
  port: number;
  base: string;
  /** The port this client started on — what a later drift is measured against. */
  readonly initialPort: number;
  private listeners: PortChangeListener[] = [];
  private candidatesFn: () => number[];
  private now: () => number;
  /**
   * The earliest call sent from here that timed out with nothing answered
   * since — what After Effects is very probably still on. Every op this
   * process forwards comes through here, its own and (when it runs the front
   * desk) every other session's, so one record covers them all.
   */
  private stuck: Stuck | null = null;
  /** When a /health last went unanswered, and how long it had waited. */
  private silentAt = Number.NEGATIVE_INFINITY;
  private silentProbeMs = 0;
  /** The busy re-check in flight, shared by every call that arrives while it runs. */
  private busyCheck: Promise<BusyEvidence | null> | null = null;

  constructor(port?: number, opts: HttpClientOptions = {}) {
    this.port = port ?? discoverPort();
    this.initialPort = this.port;
    this.base = `http://127.0.0.1:${this.port}`;
    this.candidatesFn = opts.candidates ?? portCandidates;
    this.now = opts.now ?? Date.now;
  }

  /** The call the busy guard believes After Effects is still on, if any. For tests. */
  stuckCall(): Readonly<Stuck> | null {
    return this.stuck;
  }

  /** A /health body answered: an idle evalScript chain proves the stuck call is over. */
  private noteHealth(h: PanelHealth): void {
    if (!h.evalBusy) this.stuck = null;
  }

  /**
   * Is After Effects still on the stuck call? One quick /health decides.
   *
   * Unanswered: the panel's JavaScript thread is held — ExtendScript runs on
   * it, measured to block /health for a script's whole duration
   * (docs/fragile-areas-bridge.md) — so busy. Answered with `evalBusy`: the
   * thread is free but After Effects has not answered the script it was
   * handed — what a dialog or a menu looks like if CEP keeps running through
   * one — so busy, unless that script started after the stuck call gave up and
   * so cannot be it. Answered idle: AE is free. Refused, or anything else: not
   * this guard's to report; the op goes out and meets the bridge's own
   * diagnosis.
   */
  private checkBusy(): Promise<BusyEvidence | null> {
    if (this.now() - this.silentAt < RECENT_SILENCE_MS) {
      return Promise.resolve({ kind: "silent", probeMs: this.silentProbeMs });
    }
    if (!this.busyCheck) {
      const p = (async (): Promise<BusyEvidence | null> => {
        let h: PanelHealth;
        try {
          const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(BUSY_PROBE_MS) });
          if (!r.ok) throw new Error(`health HTTP ${r.status}`);
          h = (await r.json()) as PanelHealth;
        } catch (e) {
          if (isTimeoutError(e)) {
            this.silentAt = this.now();
            this.silentProbeMs = BUSY_PROBE_MS;
            return { kind: "silent", probeMs: BUSY_PROBE_MS };
          }
          return null;
        }
        this.noteHealth(h);
        const running = h.evalBusy;
        if (!running || !this.stuck) return null;
        if (running.op !== this.stuck.op && this.now() - running.ms > this.stuck.timedOutAt + STARTED_AFTER_MARGIN_MS) {
          // Started after the stuck call gave up: that call is over, and this
          // is ordinary work the next call can wait behind like any other.
          this.stuck = null;
          return null;
        }
        return { kind: "running", op: running.op, ms: running.ms };
      })().finally(() => {
        if (this.busyCheck === p) this.busyCheck = null;
      });
      this.busyCheck = p;
    }
    return this.busyCheck;
  }

  /**
   * Refuse `op` unsent while After Effects is still on a call that timed out.
   *
   * Without this, every call made while After Effects was held waited its own
   * full limit (120 s by default) behind the stuck one, then still ran once AE
   * was free — late, out of order, after its caller had been told it timed
   * out. Now a call after a timeout re-checks once, quickly: still busy, it
   * gets `AeBusyError` at once — the not-sent kind, so the agent may send it
   * again, which a timeout forbids — and free, the record is dropped and the
   * call goes out as normal.
   */
  private async refuseWhileStuck(op: string): Promise<void> {
    if (!this.stuck) return;
    const evidence = await this.checkBusy();
    const stuck = this.stuck;
    if (!evidence || !stuck) return;
    const t = this.now();
    throw new AeBusyError(
      op,
      { op: stuck.op, sentAgoMs: t - stuck.sentAt, timedOutAgoMs: t - stuck.timedOutAt, limitMs: stuck.limitMs },
      evidence
    );
  }

  /** The ports a rediscovery will ask, in order. Exposed so `check_setup` asks the same ones. */
  candidates(): number[] {
    return this.candidatesFn();
  }

  onPortChange(listener: PortChangeListener): void {
    this.listeners.push(listener);
  }

  /**
   * Move to another port and let the dependants follow before anything else
   * is sent there. The wait is bounded: a listener that never settles must not
   * turn a port switch into a hang.
   */
  async switchPort(next: number): Promise<void> {
    const previous = this.port;
    if (next === previous) return;
    this.port = next;
    // The busy record was about the panel on the old port.
    this.stuck = null;
    this.silentAt = Number.NEGATIVE_INFINITY;
    this.base = `http://127.0.0.1:${next}`;
    logger.warn(`Bridge port changed: ${previous} -> ${next}`);
    await Promise.race([
      Promise.all(this.listeners.map((l) => Promise.resolve().then(() => l(next, previous)).catch((e) => {
        logger.warn(`port-change listener failed: ${(e as Error).message}`);
      }))),
      new Promise<void>((r) => setTimeout(r, LISTENER_SETTLE_MS).unref?.()),
    ]);
  }

  /**
   * Ask the candidate ports where the panel is now. Returns the probe that
   * answered as the panel, or null — and the whole list of what was asked, so
   * a failure can say what it looked at.
   */
  async rediscover(): Promise<LocateResult> {
    return locatePanel(this.candidates());
  }

  // `bundleHash` is absent on panels older than 0.3 and `clientHash` on panels
  // older than issue #243; the version gate reads either absence as a panel
  // that predates this server.
  async health(): Promise<PanelHealth> {
    try {
      const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`health HTTP ${r.status}`);
      const h = (await r.json()) as PanelHealth;
      this.noteHealth(h);
      return h;
    } catch (e) {
      // A busy AE blows this 2s probe long before it blows the op timeout, and
      // check_setup is exactly what a confused user runs next — so this failure
      // must not claim the panel is gone either.
      if (isTimeoutError(e)) {
        this.silentAt = this.now();
        this.silentProbeMs = HEALTH_TIMEOUT_MS;
        throw new BridgeTimeoutError(this.port, HEALTH_TIMEOUT_MS, { op: "health", adjustable: false });
      }
      throw new BridgeUnreachableError(this.port, e as Error);
    }
  }

  /**
   * One POST to /op on the current port. Its own `AbortSignal.timeout`, created
   * here, so a retry after a port switch gets the full budget rather than the
   * remainder of a clock that started before the refusal.
   */
  private async postOp(op: string, args: unknown, progressToken?: string | number, opts: RunOpOptions = {}): Promise<unknown> {
    let resp: Response;
    const timeoutMs = opts.timeoutMs ?? opTimeoutMs(op);
    const sentAt = this.now();
    try {
      resp = await fetch(`${this.base}/op`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders(this.port) },
        // `timeoutMs`: how long this request's own timeout runs, from now. The
        // panel starts the same span on its monotonic clock when the request
        // arrives — after this send, so its deadline is never earlier than
        // ours — and drops the call unrun if its turn comes later than that
        // (plus a grace). Relative on purpose: an absolute time would break on
        // a clock change or a sleep. So a call this server has already
        // reported as timed out never runs late, out of order.
        body: JSON.stringify({ op, args: args ?? {}, progressToken, timeoutMs }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      // Timed out and refused are different diagnoses with different remedies.
      // Collapsing them into "cannot reach the panel" is what sends people off
      // restarting a bridge that was only busy.
      if (isTimeoutError(e)) {
        // The earliest is kept: the panel runs calls in order, so a later one
        // that timed out was waiting behind it, not running.
        if (!this.stuck) this.stuck = { op, sentAt, timedOutAt: this.now(), limitMs: timeoutMs };
        throw new BridgeTimeoutError(this.port, timeoutMs, { op });
      }
      // A reset is a third case (#163): the request reached a panel, so it is
      // not "unreachable" — and must not be, because runOp re-sends those.
      if (!isUnsentError(e) && isResetError(e)) throw new BridgeResetError(this.port, op, e as Error);
      throw new BridgeUnreachableError(this.port, e as Error);
    }
    // A refusal is not an After Effects error and must not be dressed as one.
    if (resp.status === 401 || resp.status === 403) {
      throw new BridgeAuthError(this.port, panelToken(this.port) !== null);
    }
    // Any other answer to an op came back through the panel's evalScript
    // chain, which runs one call at a time in order: whatever timed out before
    // it is over.
    this.stuck = null;
    let data: OpResult;
    try { data = (await resp.json()) as OpResult; }
    catch {
      throw new AeError(`Bridge returned non-JSON (HTTP ${resp.status})`, undefined, undefined, undefined, undefined, true);
    }
    if (!data.ok) {
      // After Effects declining to run the call is worded by the server, so it
      // names the op as the agent knows it, and a follower gets the same text.
      if (data.code === EVAL_REFUSED_CODE) throw new AeError(evalRefusedText(op), undefined, undefined, data.code);
      throw new AeError(data.error, data.stack, data.line, data.code, data.source);
    }
    return data.result;
  }

  /**
   * Forward an op, following the panel if it has moved.
   *
   * The port is discovered once, at construction, and every op posts there —
   * which is how `check_setup` could report the panel healthy on 7777 while
   * every op failed on 7778 for a week (issue #92): the panel had moved after
   * this server read the port file. So a *refused* connection is taken as a
   * cue to look again. Only a refusal, and this is the whole safety argument:
   * refused means the request never reached a panel, so sending it again
   * cannot run anything twice. A timeout is the opposite case — the call did
   * reach After Effects and may still be running — and must never be retried
   * (issue #43 is what a duplicated `run_jsx` costs).
   *
   * The retry happens only when the search turns up a *different* port that
   * answers as the panel. The same port answering again means the refusal was
   * something else, and that is the original error's story to tell.
   */
  async runOp(op: string, args: unknown, progressToken?: string | number, opts: RunOpOptions = {}): Promise<unknown> {
    await this.refuseWhileStuck(op);
    try {
      return await this.postOp(op, args, progressToken, opts);
    } catch (e) {
      if (!(e instanceof BridgeUnreachableError)) throw e;
      const refusedPort = this.port;
      const located = await this.rediscover();
      if (located.found && located.found.port !== refusedPort) {
        logger.warn(
          `\`${displayOp(op)}\` was refused on port ${refusedPort}; the panel is answering on port ${located.found.port}. Switching and re-sending once.`
        );
        await this.switchPort(located.found.port);
        opts.beforeRetry?.();
        return await this.postOp(op, args, progressToken, opts);
      }
      // Nothing better found. The refusal stands, but the message says what
      // was looked at — a reader told only "cannot reach 7780" would go and
      // check 7777 by hand, which the server has just done for them.
      const summary = probeSummary(located);
      if (summary) (e as BridgeUnreachableError).message += `\n${summary}`;
      throw e;
    }
  }

  /**
   * Ask the panel to stop a batch job, and say whether it agreed.
   *
   * Throws on every outcome but a confirmed one (issue #158): this used to
   * ignore the response and log a fetch error, so `cancel_job` answered ok for
   * a cancel the panel never received. The panel's `_cancel_job` runs on the
   * same serialized evalScript chain as the batch's chunks, so the answer can
   * wait behind a chunk — the timeout is the slow-op one for that reason.
   *
   * Resolves `{known: false}` when the panel answered but holds no such job —
   * After Effects or the panel restarted since the batch started.
   */
  async cancel(jobId: string): Promise<{ known: boolean; error?: string }> {
    const timeoutMs = opTimeoutMs("run_batch");
    let resp: Response;
    try {
      resp = await fetch(`${this.base}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders(this.port) },
        body: JSON.stringify({ jobId }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (isTimeoutError(e)) throw new BridgeTimeoutError(this.port, timeoutMs, { op: "cancel_job" });
      if (!isUnsentError(e) && isResetError(e)) throw new BridgeResetError(this.port, "cancel_job", e as Error);
      throw new BridgeUnreachableError(this.port, e as Error);
    }
    if (resp.status === 401 || resp.status === 403) {
      throw new BridgeAuthError(this.port, panelToken(this.port) !== null);
    }
    let data: { ok?: boolean; error?: string; result?: { ok?: boolean; error?: string } | null };
    try { data = (await resp.json()) as typeof data; }
    catch {
      throw new AeError(`The panel answered the cancel with non-JSON (HTTP ${resp.status}); the cancel is not confirmed.`);
    }
    if (!data.ok) {
      throw new AeError(`The panel could not cancel the job: ${data.error ?? `HTTP ${resp.status}`}`);
    }
    if (!data.result || data.result.ok !== true) {
      return { known: false, error: data.result?.error ?? "no answer from _cancel_job" };
    }
    return { known: true };
  }
}
