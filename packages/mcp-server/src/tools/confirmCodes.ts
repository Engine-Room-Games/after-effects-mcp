/**
 * One-time confirmation codes, for clients that cannot show a prompt (#313).
 *
 * `tools/confirm.ts` asks the person through MCP elicitation. Some clients
 * cannot show that: they declare no form capability (the Claude desktop app's
 * Chat tab, 20.12914.0), or declare it and answer "method not found". Before
 * this, the three destructive tools simply ran there and nobody was asked.
 *
 * Now the first call changes nothing. It comes back as an error that says what
 * would happen, tells the agent to ask the user in chat, and carries a code;
 * the same call with the code in `confirmationCode` runs.
 *
 * **What this is not.** The server cannot see the chat, so it cannot know that
 * the agent asked, or what the user said. An agent can pass the code straight
 * back. That makes skipping the question a deliberate act against a written
 * instruction; it does not make it impossible. Every text here is written to
 * that, and none claims the user confirmed.
 *
 * A code is good for one run of one call:
 * - made here, at random, and kept only in this process's memory;
 * - bound to the tool and a digest of its arguments (an answer the user gives
 *   along with the yes, `saveCurrent`, is left out of the digest and must be
 *   spelt out with the code instead — see `USER_CHOICES`);
 * - bound to what the user was to be told, and to the open project. Both are
 *   read again under the write lease, and a code whose question has changed is
 *   spent without running;
 * - superseded when the same call is asked about again, and withdrawn when a
 *   prompt for that call was sent or the call was stopped, so one yes never
 *   runs twice and a code never outlives a no.
 *
 * Once its call has been handed to After Effects, a code says so until the
 * answer is back (`settle`). A timeout or a reset never brings one, and then
 * presenting the code again must not be told "nothing was changed".
 */

import { createHash, randomBytes } from "node:crypto";
import { schemas } from "@engineroom/shared";
import { AeError, provesUnsent } from "../util/errors.js";

/** How long the user has to answer in chat. */
export const CODE_TTL_MS = 10 * 60_000;
/** Codes remembered at once, spent ones included (they explain a reuse). */
const MAX_CODES = 200;

/**
 * Arguments that are the user's answer rather than the agent's request. The
 * prompt offers them as a field; in chat the agent asks. Not part of what a
 * code is bound to, or "yes, and save first" would need a second question.
 */
const USER_CHOICES: Readonly<Record<string, readonly string[]>> = { revert_comp: ["saveCurrent"] };

/** Which project is open: its path, and the document id in its metadata. Either may be unknown. */
export type ProjectId = { path: string | null; docId: string | null };

/** What the user is to be told, what of it has to stay true (`state`, else the sentence itself), and the project it is about. */
export type Told = { message: string; state?: string; project?: ProjectId };

/**
 * Why a code runs nothing, and what to do about it. `landed: "unknown"` when
 * the code's own call was sent and never answered: nothing may then be said
 * about whether the project changed.
 */
export type CodeRefusal = { why: string; next: string; landed?: "unknown" };

/** `sent`: handed to After Effects, and no answer has come back. */
type Spent = "sent" | "used" | "superseded" | "withdrawn" | "stopped" | "changed";
type Entry = { tool: string; key: string; told: Told; expiresAt: number; spent?: Spent };

/** JSON with sorted keys, so key order never makes two equal calls differ. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex");

/**
 * The arguments without those that only spell out the default the schema
 * documents, batch steps included: `force: false` and no `force` are the same
 * call, and declining one has to withdraw the code of the other.
 */
function withoutDefaults(op: string, args: Record<string, unknown>): Record<string, unknown> {
  const schema = (schemas.OpSchemas as Record<string, { shape?: Record<string, { meta?: () => { default?: unknown } | undefined }> }>)[op];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    const d = schema?.shape?.[k]?.meta?.()?.default;
    if (v === undefined || (d !== undefined && canonical(d) === canonical(v))) continue;
    out[k] = v;
  }
  if (op === "run_batch" && Array.isArray(out.ops)) {
    out.ops = (out.ops as { op: string; args?: unknown }[]).map((s) => ({
      op: s.op,
      args: withoutDefaults(s.op, (s.args && typeof s.args === "object" ? s.args : {}) as Record<string, unknown>),
    }));
  }
  return out;
}

function callKey(tool: string, args: Record<string, unknown>): string {
  const bound = withoutDefaults(tool, args);
  for (const k of USER_CHOICES[tool] ?? []) delete bound[k];
  return digest(canonical(bound));
}

/**
 * True when the open project is the one that was open. A first save gives a
 * path to the same document, which keeps its id; with no id to go by it cannot
 * be told from opening another project. Any other change of path counts as
 * another project: a Save As changes the document id too (measured, AE 26.5).
 */
function sameProject(was: ProjectId | undefined, now: ProjectId | undefined): boolean {
  if (!was || !now) return was === now;
  return was.docId === now.docId && (was.path === now.path || (was.path === null && was.docId !== null));
}

/** Why what the user was asked about no longer holds, or null while it does. */
export function changedSince(was: Told, now: Told | null): string | null {
  if (!now) return "what the user was asked about no longer holds";
  if (!sameProject(was.project, now.project)) {
    // Two known ids that differ are two documents: a first save keeps its id.
    const idsDiffer = was.project?.docId != null && now.project?.docId != null && was.project.docId !== now.project.docId;
    if (!idsDiffer && was.project?.path === null && now.project && now.project.path !== null) {
      return (
        "the project had never been saved when the user was asked, and the one open now has a file. Either it was saved for the " +
        "first time or another project was opened, and the server cannot tell which"
      );
    }
    return "a different project is open than when the user was asked (or it was saved under another name since)";
  }
  if ((was.state ?? was.message) === (now.state ?? now.message)) return null;
  return was.message === now.message
    ? "what the user was asked about has changed since, though it reads the same"
    : `what the user was asked about has changed since. The question would now be: ${now.message}`;
}

export class ConfirmationCodes {
  private readonly codes = new Map<string, Entry>();
  constructor(private readonly now: () => number = Date.now) {}

  /** A new code for this call. Any earlier one for the same call stops working. */
  issue(tool: string, args: Record<string, unknown>, told: Told): string {
    this.withdraw(tool, args, "superseded");
    let code: string;
    do code = randomBytes(4).toString("hex");
    while (this.codes.has(code));
    this.codes.set(code, { tool, key: callKey(tool, args), told, expiresAt: this.now() + CODE_TTL_MS });
    while (this.codes.size > MAX_CODES) this.codes.delete(this.codes.keys().next().value as string);
    return code;
  }

  /**
   * Why this code cannot run this call, or null. Changes nothing, so a slip in
   * the arguments does not cost the user's answer. `at` is when the call
   * arrived: time spent queueing behind other writes is not the user's delay.
   */
  problem(tool: string, args: Record<string, unknown>, code: string, at: number): CodeRefusal | null {
    const again = `To ask again, call ${tool} without a code and put what it returns to the user.`;
    const refuse = (why: string, next = again): CodeRefusal => ({ why, next });
    const e = this.codes.get(code);
    if (!e) return refuse("this server did not give out that confirmationCode, or no longer has it (codes are lost when it restarts)");
    if (e.tool !== tool) return refuse(`that confirmationCode was given for ${e.tool}, not for ${tool}`);
    if (e.key !== callKey(tool, args)) {
      return refuse("that confirmationCode was given for the same tool with different arguments", `The user was asked about that other call, not this one. ${again}`);
    }
    if (e.spent === "sent") {
      return {
        landed: "unknown",
        why:
          "the call this confirmationCode was for never got an answer, and it is not known whether it reached After Effects, " +
          "so it may have taken effect, or may still",
        next:
          `Read the project back first (list_comps, or list_layers on the comp) to see whether it landed. ` +
          `Only if it did not and the user still wants it, call ${tool} without a code and ask them again.`,
      };
    }
    if (e.spent === "used") return refuse("that confirmationCode has already been used by a call that was answered, and each one works once");
    if (e.spent === "superseded") return refuse("that confirmationCode was replaced by a newer one for the same call");
    if (e.spent === "withdrawn") return refuse("that confirmationCode was withdrawn, because the app has since been sent a confirmation prompt for the same call");
    if (e.spent === "stopped") return refuse("that confirmationCode was withdrawn when the call using it was stopped");
    if (e.spent === "changed") return refuse("that confirmationCode stopped working when what it described changed");
    if (at > e.expiresAt) return refuse(`that confirmationCode expired; each one lasts ${CODE_TTL_MS / 60_000} minutes`);
    for (const k of USER_CHOICES[tool] ?? []) {
      if (typeof args[k] !== "boolean") {
        return refuse(
          `the call does not say what the user chose for ${k}`,
          `Send it again with the same code and ${k} true or false, as they answered; ask them if they have not said.`
        );
      }
    }
    return null;
  }

  /**
   * Spend the code, or say why not. Called with the write lease held and
   * `told` read under it, so nothing another session writes can land between
   * this and the run. Null `told`: there is no longer anything to ask about.
   * The caller sends the call next, with nothing awaited in between, and
   * reports what came of it to `settle`.
   */
  redeem(tool: string, args: Record<string, unknown>, code: string, told: Told | null, at: number): CodeRefusal | null {
    const refusal = this.problem(tool, args, code, at);
    if (refusal) return refusal;
    const e = this.codes.get(code)!;
    const changed = changedSince(e.told, told);
    if (changed) {
      e.spent = "changed";
      return {
        why: changed,
        next: `The code is spent. To ask again, call ${tool} without a code and put what it returns to the user.`,
      };
    }
    e.spent = "sent";
    return null;
  }

  /**
   * What became of the call a code was spent on: `error` absent for a result.
   * An answer from After Effects, good or bad, was reported, so the code is
   * used. A failure proven to have sent nothing gives it back. Anything else,
   * or an answer nobody was left to receive (`delivered` false), stays `sent`.
   */
  settle(code: string, delivered: boolean, error?: unknown): void {
    const e = this.codes.get(code);
    if (e?.spent !== "sent") return;
    if (error !== undefined && provesUnsent(error)) e.spent = delivered ? undefined : "stopped";
    else if (delivered && (error === undefined || (error instanceof AeError && !error.unreadable))) e.spent = "used";
  }

  /** Stop any live code for this call from working. */
  withdraw(tool: string, args: Record<string, unknown>, why: Spent = "withdrawn"): void {
    const key = callKey(tool, args);
    for (const e of this.codes.values()) if (!e.spent && e.tool === tool && e.key === key) e.spent = why;
  }
}

/**
 * Take `confirmationCode` off a call's arguments. Done for every call, before
 * anything else reads them: After Effects never sees it, whatever the client
 * can show and whether or not asking is switched on. An empty one is no code.
 */
export function splitConfirmationCode(args: Record<string, unknown>): { args: Record<string, unknown>; code: string | undefined } {
  const { confirmationCode, ...rest } = args;
  const code = typeof confirmationCode === "string" ? confirmationCode.trim() : "";
  return { args: rest, code: code === "" ? undefined : code };
}
