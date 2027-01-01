/**
 * Asking the user before the few calls that throw work away (issue #245).
 *
 * MCP elicitation (`elicitation/create`) lets a server put a question in front
 * of the person at the client, in a proper prompt, and wait for accept /
 * decline / cancel. Three tools use it, and only these three:
 *
 * - `delete_comp` — a whole comp, and with `force` the precomp layers that nest it.
 * - `purge_unused_footage` — a sweep whose size nobody can see from the call.
 * - `revert_comp` — replaces every layer in the comp; the one choice worth
 *   offering is `saveCurrent`, so the revert itself can be reverted.
 *
 * Everything else is deliberately not asked about. Each call is one undo step,
 * and a prompt on every `delete_layer` trains a person to click through the
 * prompt that matters. Every tool takes ids, never names, so there is no
 * ambiguous target to ask about either. A `run_batch` with any of the three
 * among its steps, at any depth, asks once for the whole batch before any of
 * it runs (`confirmedBatchSteps`), so a batch is not a way round the prompt.
 * `run_jsx` is not asked about: this is a convenience for the person, not a
 * security boundary, and the client's own tool approval gates raw scripts.
 *
 * Three rules hold it together.
 *
 * 1. **The prompt where the client can show one, a question in chat where it
 *    cannot.** `elicitation.form` in the client's capabilities (the SDK
 *    normalises the 2025-06-18 `elicitation: {}` to that) means the prompt, and
 *    then only the prompt decides. A client without it, or one that advertised
 *    it and answers "method not found" (`cannotElicit` trusts the JSON-RPC code
 *    from the wire, never the client's text), gets `askInChatMessage`: nothing
 *    runs, and the agent is given a one-time code to send back once the user
 *    has said yes (`confirmCodes.ts`, which also says what that cannot
 *    guarantee). Every other prompt failure is refused, and no code is given.
 * 2. **No answer is not a yes.** Decline, cancel, no answer within
 *    `confirmTimeoutMs()`, a failed prompt and the tool call itself being
 *    cancelled all return an error that says the tool was not run and nothing
 *    was changed. The error does not claim to know who answered: some hosts
 *    advertise elicitation and then answer "decline" or "cancel" by themselves
 *    without showing anything (issue #313), and the protocol gives a server no
 *    way to tell that from a person's no. So it stays a refusal, and the way
 *    out is a setting outside any tool call: `AE_MCP_SKIP_CONFIRM`.
 * 3. **This session's order is kept; no other session waits on a person.**
 *    `server.ts` takes only the session's own place in line
 *    (`SessionLine.reserve`) before the prompt, and the front desk's lock
 *    (`withDesk`) after the answer. Later writes from this session queue
 *    behind the pending confirmation, so a revert cannot land after edits the
 *    agent issued after it; other sessions on the same After Effects are not
 *    held by a dialog. A purge's approved list is re-read under the full lease
 *    (`verify`) and refused if it changed.
 *
 * The pre-reads (`get_comp`, `list_comps`, `list_checkpoints`, a `dryRun`
 * purge, `_live_probe` for which project is open) are reads:
 * no lease, no undo step. They exist so the prompt names the comp or counts
 * the items — a person shown "delete comp 4127?" cannot answer it.
 */

import { BridgeTimeoutError } from "../util/errors.js";
import { MAX_BATCH_DEPTH } from "./policy.js";
import { CODE_TTL_MS, changedSince, type CodeRefusal, type ProjectId, type Told } from "./confirmCodes.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { ElicitRequestFormParams, ElicitResult, ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { queueWaitMs } from "../bridge/writeQueue.js";
import { logger } from "../util/logger.js";

/** The tools that ask. Exported for tests and the docs; nothing else reads it. */
export const CONFIRMED_OPS: ReadonlySet<string> = new Set(["delete_comp", "purge_unused_footage", "revert_comp"]);

/**
 * True for a call that may ask: one of `CONFIRMED_OPS`, or a `run_batch`,
 * which asks once, up front, when any step at any depth is one of them —
 * otherwise wrapping `delete_comp` in a batch would be a way round the prompt.
 */
export function mayAsk(name: string): boolean {
  return CONFIRMED_OPS.has(name) || name === "run_batch";
}

/** The user's own switch: never ask, by prompt or in chat (issue #313). */
export const SKIP_CONFIRM_ENV = "AE_MCP_SKIP_CONFIRM";

/**
 * True when the user turned the prompts off. Only a plain yes counts. This is
 * the opposite of `parseSwitch` (tools/policy.ts), where an unrecognised value
 * is on: those switches take capability away, so on is their safe side, and
 * this one takes a protection away, so off is. An unexpanded `.mcpb`
 * placeholder is off for the same reason.
 */
export function skipConfirm(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env[SKIP_CONFIRM_ENV];
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v !== "" && v !== "0" && v !== "false" && v !== "no" && v !== "off") {
    logger.warn(`${SKIP_CONFIRM_ENV}=${raw} is not one of 1/0, true/false, yes/no, on/off; still asking before destructive calls.`);
  }
  return false;
}

export type BatchStep = { path: string; op: string; args: Record<string, unknown> };

/** Every confirmed step in a batch, nested batches included, in run order. */
export function confirmedBatchSteps(ops: unknown): BatchStep[] {
  const out: BatchStep[] = [];
  const walk = (list: unknown, prefix: string, depth: number) => {
    if (!Array.isArray(list) || depth > MAX_BATCH_DEPTH) return;
    list.forEach((raw, i) => {
      if (raw === null || typeof raw !== "object") return;
      const step = raw as { op?: unknown; args?: unknown };
      const path = `${prefix}ops[${i}]`;
      const args = (step.args && typeof step.args === "object" ? step.args : {}) as Record<string, unknown>;
      if (typeof step.op === "string" && CONFIRMED_OPS.has(step.op)) out.push({ path, op: step.op, args });
      if (step.op === "run_batch") walk(args.ops, `${path}.args.`, depth + 1);
    });
  };
  walk(ops, "", 0);
  return out;
}

/** The comps and checkpoints a batch's steps can be named from, as the project is now. */
type Names = { comps: Comps; checkpoints: Map<unknown, Record<string, unknown>> };

/** Every comp in the project by id, as `list_comps` summarises it. */
type Comps = Map<unknown, Record<string, unknown>>;

async function readComps(read: ReadOp): Promise<Comps> {
  const list = await read("list_comps", { include: ["size", "timing", "counts"] });
  return new Map((Array.isArray(list) ? (list as Record<string, unknown>[]) : []).map((c) => [c.id, c]));
}

/**
 * A comp by name, and, only when another comp has the same name, by what tells
 * them apart. For the reader only: it moves when the *other* comp is deleted
 * or renamed, so nothing is ever bound to it (`ConfirmPrompt.state`).
 */
function compText(comp: Record<string, unknown>, comps: Comps): string {
  const same = [...comps.values()].filter((c) => c.name === comp.name && c.id !== comp.id).length;
  if (same === 0) return `the comp ${quoted(comp.name)}`;
  const facts = [`id ${String(comp.id)}`];
  if (comp.width !== undefined) facts.push(`${String(comp.width)}x${String(comp.height)}`);
  if (typeof comp.duration === "number") facts.push(`${Math.round(comp.duration * 100) / 100} s`);
  if (comp.numLayers !== undefined) facts.push(`${String(comp.numLayers)} layer${comp.numLayers === 1 ? "" : "s"}`);
  return `the comp ${quoted(comp.name)} (one of ${same + 1} with that name: ${facts.join(", ")})`;
}

/**
 * True when `revert_comp` refuses as the project stands (checkpoint.jsx): a
 * comp renamed since its checkpoint, until `compId` confirms it, or a `compId`
 * that is not the checkpoint's comp under a new id.
 */
function revertRefused(args: Record<string, unknown>, cp: Record<string, unknown>, nameNow: unknown, comps: Comps): boolean {
  if (nameNow === undefined || cp.compName === undefined) return false;
  if (args.compId === undefined) return nameNow !== cp.compName;
  if (args.compId === cp.compId) return false;
  return nameNow !== cp.compName || (cp.originMissing !== true && comps.get(cp.compId)?.name === cp.compName);
}

/** One step in words. `plain` leaves out what only tells same-named comps apart. */
function describeStep(s: BatchStep, names: Names, plain = false): string {
  const comp = (id: unknown) => {
    const c = names.comps.get(id);
    return c ? (plain ? `the comp ${quoted(c.name)}` : compText(c, names.comps)) : `comp ${String(id)}, which is not in the project now`;
  };
  if (s.op === "delete_comp") {
    const also = [s.args.force === true ? "the precomp layers that use it" : "", s.args.purgeUnusedSolids === true ? "the solids only it used" : ""];
    return `delete ${[comp(s.args.compId), ...also.filter(Boolean)].join(" and ")}`;
  }
  if (s.op === "revert_comp") {
    const cp = names.checkpoints.get(s.args.checkpointId);
    if (!cp) return `revert a comp to checkpoint ${String(s.args.checkpointId)}, which is not in the project now`;
    if (cp.unreadable === true) return `revert a comp to checkpoint ${String(s.args.checkpointId)}, whose record is damaged, so this step will fail`;
    const id = s.args.compId ?? cp.compId;
    return (
      `revert ${comp(id)} to ${checkpointText(cp)}` +
      (s.args.saveCurrent === true ? ", saving its current state first" : "") +
      (s.args.keepCheckpoint === false ? ", then delete that checkpoint" : "") +
      // "May": an earlier step can rename the comp.
      (revertRefused(s.args, cp, names.comps.get(id)?.name, names.comps)
        ? s.args.compId === undefined
          ? ` (this step may fail without compId, because the comp was called ${quoted(cp.compName)} at the checkpoint)`
          : ` (this step may fail, because the checkpoint was taken of another comp, ${quoted(cp.compName)})`
        : "")
    );
  }
  if (s.args.dryRun === true) return "list unused footage (a dry run, removes nothing)";
  return `remove whatever ${s.args.solidsOnly === false ? "footage items" : "solids"} are unused when it runs`;
}

/**
 * The longest a prompt waits for a person. The SDK's default request timeout
 * is 60s, which is a timeout for machines; a person reading a dialog needs more.
 */
export const CONFIRM_TIMEOUT_MAX_MS = 5 * 60_000;

/**
 * How long this prompt may wait. This session's later writes queue behind a
 * pending confirmation, and each gives up after the write queue's own wait
 * (`AE_MCP_WRITE_QUEUE_WAIT_MS`). The earliest of them queued no earlier than
 * the reservation, so the prompt must give up within 90% of that wait counted
 * from the reservation — `sinceReservedMs` is the pre-read's share — or a
 * queued write would time out first with a message blaming the queue for what
 * was a dialog. Never under a second: a prompt that cannot be read is no prompt.
 */
export function confirmTimeoutMs(sinceReservedMs: number, queueWait: number = queueWaitMs()): number {
  return Math.max(1000, Math.min(CONFIRM_TIMEOUT_MAX_MS, Math.floor(queueWait * 0.9) - sinceReservedMs));
}

function spanText(ms: number): string {
  if (ms >= 60_000) {
    const m = Math.round(ms / 60_000);
    return `${m} minute${m === 1 ? "" : "s"}`;
  }
  const sec = Math.max(1, Math.round(ms / 1000));
  return `${sec} second${sec === 1 ? "" : "s"}`;
}

/** True when the client can show a form prompt. */
export function clientCanElicit(caps: ClientCapabilities | undefined): boolean {
  return !!caps?.elicitation?.form;
}

export type ConfirmPrompt = {
  message: string;
  requestedSchema: ElicitRequestFormParams["requestedSchema"];
  /** Fold the person's answers into the args. Absent: the args are unchanged. */
  apply?: (args: Record<string, unknown>, content: Record<string, unknown>) => Record<string, unknown>;
  /**
   * False: nothing to ask the person, but `verify` still runs under the lease
   * (a purge that found nothing unused must not remove what became unused
   * while it waited). Absent: ask.
   */
  ask?: boolean;
  /**
   * Run once the write lease is held, just before the forward: re-read what
   * the person approved and return why it no longer holds, or null. A
   * non-null answer refuses the call with nothing changed. Under the lease, no
   * other MCP write can land between this read and the write.
   */
  verify?: (read: ReadOp) => Promise<string | null>;
  /**
   * What was agreed to, in full, where `message` summarises it or adds detail
   * that may change without changing the answer. Compared instead of `message`.
   */
  state?: string;
  /** The project that was open when the question was made. */
  project?: ProjectId;
};

/** A read the prompt needs. Read-only, no lease. */
export type ReadOp = (op: string, args: Record<string, unknown>) => Promise<unknown>;

const NO_FIELDS: ElicitRequestFormParams["requestedSchema"] = { type: "object", properties: {} };

/** A canonical id list, to compare an approved plan with the one at write time. */
function idSet(items: { id?: unknown }[]): string {
  return items.map((i) => String(i.id)).sort().join(",");
}

function quoted(s: unknown): string {
  return `"${String(s)}"`;
}

function checkpointText(cp: Record<string, unknown>): string {
  const which = cp.label ? `checkpoint ${quoted(cp.label)}` : `checkpoint ${String(cp.checkpointId)}`;
  return `${which}${cp.createdAt ? `, saved ${String(cp.createdAt)}` : ""}`;
}

const UNDO_NOTE = "It can be undone in After Effects with Edit > Undo.";

/**
 * The question for this call, or null when there is nothing to ask — not a
 * confirmed tool, a dry run, a purge that would remove nothing, a checkpoint
 * the pre-read does not know (the tool's own refusal is the better answer).
 * A pre-read that throws propagates: it is the same failure the tool would
 * have met, and nothing has been changed.
 *
 * Whatever is asked is tied to the open project and re-read by `verify` under
 * the lease: item ids are small numbers that repeat from project to project,
 * and a dialog can stay open while the user renames a comp or opens another
 * file.
 */
export async function buildPrompt(name: string, args: Record<string, unknown>, read: ReadOp): Promise<ConfirmPrompt | null> {
  const prompt = await question(name, args, read);
  if (!prompt || prompt.ask === false) return prompt;
  prompt.project = await openProject(read);
  const own = prompt.verify;
  const was = toldBy(prompt)!;
  prompt.verify = async (read) => {
    const now = own ? { ...was, project: await openProject(read) } : toldBy(await buildPrompt(name, args, read));
    const changed = changedSince(was, now);
    if (changed) return `${changed.replace(/\.$/, "")}. Ask the user again`;
    return own ? own(read) : null;
  };
  return prompt;
}

/** Path and document id of the open project, from the live resources' probe: constant time, no undo step. */
async function openProject(read: ReadOp): Promise<ProjectId> {
  const p = (await read("_live_probe", { identity: true })) as { path?: unknown; docId?: unknown } | null;
  const text = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);
  return { path: text(p?.path), docId: text(p?.docId) };
}

async function question(name: string, args: Record<string, unknown>, read: ReadOp): Promise<ConfirmPrompt | null> {
  if (name === "run_batch") {
    // Asked once, for the whole batch, before any of it runs; a dry-run purge
    // is no reason.
    const steps = confirmedBatchSteps(args.ops).filter((s) => !(s.op === "purge_unused_footage" && s.args.dryRun === true));
    if (steps.length === 0) return null;
    const total = Array.isArray(args.ops) ? args.ops.length : 0;
    // Two reads at most, however many steps: a user cannot answer for "comp 41".
    const names: Names = { comps: new Map(), checkpoints: new Map() };
    const reverts = steps.some((s) => s.op === "revert_comp");
    if (reverts || steps.some((s) => s.op === "delete_comp")) {
      names.comps = await readComps(read);
    }
    if (reverts) {
      const listed = (await read("list_checkpoints", {})) as { checkpoints?: Record<string, unknown>[] } | null;
      for (const c of listed?.checkpoints ?? []) names.checkpoints.set(c.checkpointId, c);
    }
    const described = steps.map((s) => `${s.path}: ${describeStep(s, names)}`);
    const shown = described.slice(0, 10);
    const more = steps.length > shown.length ? `; and ${steps.length - shown.length} more` : "";
    return {
      message:
        `Run this batch of ${total} step${total === 1 ? "" : "s"}? ${steps.length === 1 ? "One step throws" : `${steps.length} steps throw`} work away — ` +
        `${shown.join("; ")}${more}. Declining runs none of it.`,
      requestedSchema: NO_FIELDS,
      // Ten steps are shown and all of them are held to.
      state: steps.map((s) => `${s.path}: ${describeStep(s, names, true)}`).join("\n"),
    };
  }
  if (name === "delete_comp") {
    const comp = (await read("get_comp", { compId: args.compId })) as Record<string, unknown> | null;
    const label = comp && comp.name !== undefined ? compText(comp, await readComps(read)) : `comp ${String(args.compId)}`;
    let message = "";
    if (args.force === true) message += " Any precomp layers that use it in other comps are deleted with it.";
    if (args.purgeUnusedSolids === true) message += " Solids only this comp used are removed too.";
    return {
      message: `Delete ${label}?${message} ${UNDO_NOTE}`,
      requestedSchema: NO_FIELDS,
      state: `delete ${String(comp?.name)}`, // the id and the options are in the arguments
    };
  }

  if (name === "purge_unused_footage") {
    if (args.dryRun === true) return null;
    const plan = (await read("purge_unused_footage", { ...args, dryRun: true })) as {
      wouldRemove?: { id?: unknown; name?: unknown }[];
      wouldRemoveCount?: number;
      solidsOnly?: boolean;
      folderName?: unknown;
    } | null;
    const items = Array.isArray(plan?.wouldRemove) ? plan!.wouldRemove! : [];
    const count = typeof plan?.wouldRemoveCount === "number" ? plan.wouldRemoveCount : items.length;
    const approved = idSet(items);
    const what = plan?.solidsOnly === false ? "footage item" : "solid";
    const where = plan?.folderName !== undefined ? ` from the folder ${quoted(plan.folderName)}` : " from the project";
    // The purge removes whatever is unused when it runs, not a list. The plan
    // the person saw (or, when nothing was unused, the empty plan nobody was
    // asked about) is read again under the lease, and the call refused unless
    // it is the same items.
    const verify = async (read: ReadOp): Promise<string | null> => {
      const now = (await read("purge_unused_footage", { ...args, dryRun: true })) as { wouldRemove?: { id?: unknown }[] } | null;
      const current = idSet(Array.isArray(now?.wouldRemove) ? now!.wouldRemove! : []);
      if (current === approved) return null;
      const n = current === "" ? 0 : current.split(",").length;
      if (count === 0) {
        return `nothing was unused when it was checked, but ${n} item${n === 1 ? " became" : "s became"} unused before it could run, and the user was never asked about ${n === 1 ? "it" : "them"}. Call it again to ask them`;
      }
      return `what is unused changed after the user confirmed (${count} item${count === 1 ? "" : "s"} approved, ${n} unused now). Ask the user again`;
    };
    if (count === 0) return { ask: false, message: "", requestedSchema: NO_FIELDS, verify };
    const shown = items.slice(0, 5).map((i) => quoted(i.name));
    const more = count > shown.length ? ` and ${count - shown.length} more` : "";
    const list = shown.length > 0 ? ` (${shown.join(", ")}${more})` : "";
    const message = `Remove ${count} unused ${what}${count === 1 ? "" : "s"}${where}${list}? No comp uses them. ${UNDO_NOTE}`;
    return { message, requestedSchema: NO_FIELDS, verify, state: `${message}\n${approved}` };
  }

  if (name === "revert_comp") {
    const listed = (await read("list_checkpoints", {})) as { checkpoints?: Record<string, unknown>[] } | null;
    const cp = (listed?.checkpoints ?? []).find((c) => c.checkpointId === args.checkpointId);
    if (!cp) return null;
    // The comp that will be overwritten, by the name it has now. The record's
    // own name is what it was called when the checkpoint was taken, and with a
    // `compId` the tool goes ahead on a comp renamed since.
    // The tool refuses both of these, and its refusal says what to do.
    if (cp.unreadable === true || (args.compId === undefined && cp.originMissing === true)) return null;
    const target = (await read("get_comp", { compId: args.compId ?? cp.compId })) as Record<string, unknown> | null;
    const now = target?.name !== undefined ? target.name : cp.compName;
    const comps = await readComps(read);
    if (revertRefused(args, cp, now, comps)) {
      // Refused by the tool too, saying what to pass: a yes here would be
      // wasted. Unless a rename lands first, when it would run unasked.
      const verify = async (read: ReadOp): Promise<string | null> => {
        const again = await question(name, args, read);
        return again && again.ask !== false
          ? "a comp was renamed while this waited, and the user was never asked. Call it again to ask them"
          : null;
      };
      return { ask: false, message: "", requestedSchema: NO_FIELDS, verify };
    }
    const renamed = cp.compName !== undefined && now !== cp.compName ? ` The checkpoint was taken when the comp was called ${quoted(cp.compName)}.` : "";
    const spent = args.keepCheckpoint === false ? " The checkpoint itself is deleted afterwards." : "";
    return {
      message:
        `Revert ${target?.name !== undefined ? compText(target, comps) : "this comp"} to ${checkpointText(cp)}?${renamed} ` +
        `Every layer in it is replaced by the checkpoint's; changes made since are lost unless saved first.${spent}`,
      state: `revert ${String(now)} to ${checkpointText(cp)} of ${String(cp.compName)}`,
      requestedSchema: {
        type: "object",
        properties: {
          saveCurrent: {
            type: "boolean",
            title: "Save the current state first",
            description: "Keep a checkpoint of the comp as it is now, so this revert can itself be reverted.",
            default: args.saveCurrent === true,
          },
        },
      },
      apply: (a, content) =>
        typeof content.saveCurrent === "boolean" ? { ...a, saveCurrent: content.saveCurrent } : a,
    };
  }

  return null;
}

/**
 * Send the prompt. `signal` aborts it — the tool call was cancelled, or this
 * module's own timer ran out; the SDK then tells the client to withdraw it.
 * Whatever request timeout the sender sets must sit above `timeoutMs`, so
 * that the only "no answer in time" is the one measured here.
 */
export type Elicit = (params: ElicitRequestFormParams, signal: AbortSignal, timeoutMs: number) => Promise<ElicitResult>;

export type ConfirmOutcome =
  | { proceed: true; args: Record<string, unknown> }
  /** The client turned out to have no prompt to show; the caller asks through the agent. */
  | { proceed: false; cannotAsk: true }
  | { proceed: false; cannotAsk?: undefined; message: string };

/** The refusal, in words that cannot be read as a success. */
export function notRunMessage(
  tool: string,
  why: string,
  next = "Do not call it again unless the user asks you to; tell them it was not done."
): string {
  return `${tool} was not run: ${why}${/[.!?]$/.test(why) ? "" : "."} Nothing in the After Effects project was changed. ${next}`;
}

/**
 * What to do after a prompt that did not end in a yes. One text per case,
 * because each knows something different (issue #313). All three allow the call
 * again when the user asks for it; none reads the outcome as permission.
 */

/**
 * The app answered "decline" or "cancel". That may be the user, or a host with
 * no prompt to show answering for them (the Claude Agent SDK does, documented,
 * when its host sets no `onElicitation`; measured at 2 ms). The spec makes a
 * decline an explicit no and a cancel a dismissal without a choice, so only a
 * decline the user saw is called their answer. Speed is reported and never
 * acted on: an instant answer can also be a hook or policy the user set up,
 * which the text says to leave alone. The only case that names the skip switch,
 * because it is the only one an app answering by itself explains.
 */
function afterDecline(tool: string, action: "decline" | "cancel"): string {
  const theirs = action === "decline" ? "the user's own no" : "the user closing it without choosing";
  const seen =
    action === "decline"
      ? "If they saw it, that was their answer."
      : "If they saw it, they closed it without choosing, which is neither a yes nor a no: ask what they want.";
  return (
    `Some apps answer this prompt themselves without ever showing it, and the server cannot tell that from ${theirs}. ` +
    `Tell the user it was not done and ask whether they saw a prompt; do not call ${tool} again or do the same thing another way unless they ask you to. ` +
    `${seen} If they did not, something answered for them. If that is a hook or policy they set up, leave it in place; ` +
    `otherwise suggest they update the app first, since a newer version may show the question. Only if it still never appears, ` +
    `they can turn these prompts off by setting ${SKIP_CONFIRM_ENV}=1 in this server's configuration and restarting the app. ` +
    `That is the user's change to make, not yours.`
  );
}

/** What a code is bound to, or null when there is nothing to ask about. */
export function toldBy(prompt: ConfirmPrompt | null): Told | null {
  return prompt && prompt.ask !== false ? { message: prompt.message, state: prompt.state, project: prompt.project } : null;
}

/** A refused code, in words. Where the code's own call may have landed, it says so instead of "nothing was changed". */
export function codeRefusalMessage(tool: string, r: CodeRefusal): string {
  if (r.landed === "unknown") return `${tool} was not sent again: ${r.why}. This second call changed nothing. ${r.next}`;
  return notRunMessage(tool, r.why, r.next);
}

/**
 * The answer to a first call on a client with no prompt to show (#313). An
 * error, so it cannot be read as done. It states only what the server knows:
 * it never says the user will be asked, or was.
 *
 * "client does not support form elicitation" is the SDK's own wording, kept on
 * purpose: the Claude desktop app (20.12914.0) looks for it in a failed call
 * from a Code session and reconnects that session in a way that can prompt.
 */
export function askInChatMessage(tool: string, prompt: ConfirmPrompt, code: string): string {
  const choices = Object.keys(prompt.requestedSchema.properties);
  const offersSave = choices.includes("saveCurrent");
  return (
    `${tool} has not run yet: this client does not support form elicitation, so the server cannot ask the user itself. ` +
    `Nothing in the After Effects project was changed.\n` +
    `The question for the user: ${prompt.message}\n` +
    `Ask them this in the chat and wait for their reply. ` +
    `Ask even if they requested it earlier: they have not seen this description. ` +
    (offersSave
      ? `Ask too whether to save the comp's current state first (saveCurrent), so that the revert can itself be reverted. `
      : "") +
    `Only after they say yes, make the same call again with confirmationCode: "${code}"` +
    `${offersSave ? " and saveCurrent true or false, as they chose" : " and nothing else changed"}. ` +
    `The code works once, for this call only, for ${CODE_TTL_MS / 60_000} minutes. If they say no or do not answer, do not use it. ` +
    `The server cannot check that you asked, so using the code without their yes is you deciding to discard their work. ` +
    `If nobody is there to ask, leave it undone and say so; for unattended use the user can turn the question off themselves with ${SKIP_CONFIRM_ENV}=1.`
  );
}

/** Nobody answered in time. The user may simply be away, so no cause is claimed and no switch is offered. */
function afterTimeout(tool: string): string {
  return (
    `That is not a no: the user may be away or may not have noticed the prompt. ` +
    `Tell them it was not done, and call ${tool} again only when they ask you to; it will ask them again.`
  );
}

/** The prompt failed: the user may have said yes, said no, or never seen it. An accept that fails the schema check lands here. */
function afterFailure(tool: string): string {
  return (
    `What the user wanted is not known: they may have answered yes or no, or never have seen the prompt. ` +
    `Tell them the prompt failed and it was not done, and call ${tool} again only when they ask you to.`
  );
}

/**
 * An error's message without the SDK's prefix repeated: an McpError the
 * client raised arrives wrapped again ("MCP error -32603: MCP error -32603: …").
 */
function errorText(e: unknown): string {
  const m = (e as Error)?.message ?? String(e);
  return m.replace(/^(MCP error -?\d+: )(?:MCP error -?\d+: )+/, "$1");
}

/**
 * The only failures that mean "this client cannot show a prompt at all": the
 * method is not implemented (JSON-RPC -32601), or the SDK refused to send for
 * want of the capability. Anything else — an answer that failed the SDK's
 * schema check, a client signalling dismissal as an error, a transport fault —
 * may be a person who said no, and is refused.
 */
export function cannotElicit(e: unknown): boolean {
  // Anything the client answered arrives as an McpError, and its message is
  // the client's own text: only the JSON-RPC code is trusted from the wire.
  if (e instanceof McpError) return e.code === ErrorCode.MethodNotFound;
  // The SDK's own refusal, thrown before anything is sent, is a plain Error.
  // A client cannot produce one of those, whatever its message says.
  return e instanceof Error && /^Client does not support (form |url )?elicitation/i.test(e.message);
}

/**
 * A read made for the prompt (or its re-check) failed. Said in this call's
 * own words: the bridge's timeout sentence warns that a write may still land,
 * and here no write was ever sent.
 */
export function preReadFailureMessage(tool: string, op: string, e: unknown): string {
  // Not the timeout's own sentence: it says the op may still land in After
  // Effects, true of a write and false here, where only a read was sent.
  const what =
    e instanceof BridgeTimeoutError
      ? `After Effects did not answer the read before its confirmation (${op}) in time — it may be busy`
      : `the read before its confirmation (${op}) failed: ${(e as Error)?.message ?? String(e)}`;
  return notRunMessage(
    tool,
    `${what}. Nothing that changes the project was sent`,
    "Calling it again once After Effects answers is safe."
  );
}

/**
 * Ask, and say whether to go on. `signal` is the tool call's own: a client
 * that cancels the call has withdrawn the question too.
 */
export async function confirmWithUser(
  tool: string,
  args: Record<string, unknown>,
  prompt: ConfirmPrompt,
  elicit: Elicit,
  signal?: AbortSignal,
  log: (message: string) => void = () => {},
  timeoutMs: number = CONFIRM_TIMEOUT_MAX_MS
): Promise<ConfirmOutcome> {
  let answer: ElicitResult;
  // "No answer in time" is this timer and nothing else. An error code from the
  // wire is the client's to choose: a client answering -32001 (the SDK's
  // request-timeout code) is a failed prompt, not a person who never looked.
  const expiry = new AbortController();
  const timer = setTimeout(() => expiry.abort(), timeoutMs);
  timer.unref?.();
  const askedAt = Date.now();
  const both = signal ? AbortSignal.any([signal, expiry.signal]) : expiry.signal;
  try {
    answer = await elicit({ mode: "form", message: prompt.message, requestedSchema: prompt.requestedSchema }, both, timeoutMs);
  } catch (e) {
    if (signal?.aborted) return { proceed: false, message: notRunMessage(tool, "the call was cancelled while the confirmation prompt was open") };
    if (expiry.signal.aborted) {
      return {
        proceed: false,
        message: notRunMessage(tool, `nobody answered the confirmation prompt within ${spanText(timeoutMs)}`, afterTimeout(tool)),
      };
    }
    if (cannotElicit(e)) {
      // The client said it could show a prompt and then turned out not to
      // implement it, so it gets what every client without elicitation gets.
      log(`${tool}: the client advertised elicitation but does not implement it (${errorText(e)}); the agent is told to ask in chat.`);
      return { proceed: false, cannotAsk: true };
    }
    return { proceed: false, message: notRunMessage(tool, `the confirmation prompt failed (${errorText(e)})`, afterFailure(tool)) };
  } finally {
    clearTimeout(timer);
  }
  if (answer.action === "accept") {
    const content = (answer.content ?? {}) as Record<string, unknown>;
    return { proceed: true, args: prompt.apply ? prompt.apply(args, content) : args };
  }
  // The client's word, not the user's: see `afterDecline`.
  const took = Date.now() - askedAt;
  const after = took < 1000 ? `${took} ms` : spanText(took);
  return {
    proceed: false,
    message: notRunMessage(tool, `the app answered "${answer.action}" to the confirmation prompt, ${after} after it was sent`, afterDecline(tool, answer.action)),
  };
}
