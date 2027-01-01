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
 * - bound to what the user was to be told. That is read again under the write
 *   lease, and a code whose question has changed is spent without running;
 * - superseded when the same call is asked about again, and withdrawn when a
 *   prompt for that call was answered, so one yes never runs twice and a code
 *   never outlives a no.
 */

import { createHash, randomBytes } from "node:crypto";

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

/** What the user is to be told: the sentence, and any exact set behind it. */
export type Told = { message: string; state?: string };

/** Why a code runs nothing, and what to do about it. */
export type CodeRefusal = { why: string; next: string };

type Spent = "used" | "superseded" | "withdrawn" | "changed";
type Entry = { tool: string; key: string; told: string; expiresAt: number; spent?: Spent };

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

function callKey(tool: string, args: Record<string, unknown>): string {
  const bound = { ...args };
  for (const k of USER_CHOICES[tool] ?? []) delete bound[k];
  return digest(canonical(bound));
}

const toldKey = (t: Told) => digest(canonical([t.message, t.state ?? null]));

export class ConfirmationCodes {
  private readonly codes = new Map<string, Entry>();
  constructor(private readonly now: () => number = Date.now) {}

  /** A new code for this call. Any earlier one for the same call stops working. */
  issue(tool: string, args: Record<string, unknown>, told: Told): string {
    this.withdraw(tool, args, "superseded");
    let code: string;
    do code = randomBytes(4).toString("hex");
    while (this.codes.has(code));
    this.codes.set(code, { tool, key: callKey(tool, args), told: toldKey(told), expiresAt: this.now() + CODE_TTL_MS });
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
    if (e.spent === "used") return refuse("that confirmationCode has already been used, and each one works once");
    if (e.spent === "superseded") return refuse("that confirmationCode was replaced by a newer one for the same call");
    if (e.spent === "withdrawn") return refuse("that confirmationCode was withdrawn, because this app has since answered a confirmation prompt for the same call");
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
   */
  redeem(tool: string, args: Record<string, unknown>, code: string, told: Told | null, at: number): CodeRefusal | null {
    const refusal = this.problem(tool, args, code, at);
    if (refusal) return refusal;
    const e = this.codes.get(code)!;
    if (!told || toldKey(told) !== e.told) {
      e.spent = "changed";
      return {
        why: told
          ? `what the user was to be asked about has changed since. It would now be: ${told.message}`
          : "what the user was to be asked about is no longer there",
        next: `The code is spent. To ask again, call ${tool} without a code and put what it returns to the user.`,
      };
    }
    e.spent = "used";
    return null;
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
