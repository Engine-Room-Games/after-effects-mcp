// Confirmations through MCP elicitation (issue #245).
//
// delete_comp, purge_unused_footage and revert_comp ask the person first. Pinned
// here, through the real MCP server over an in-memory transport against a stub
// bridge:
//
// - a client WITHOUT the capability, or answering "method not found", runs
//   nothing on the first call: it gets the question and a one-time code, and
//   the code runs that call once (issue #313);
// - a code never overrides what a prompt came to;
// - with it, accept forwards the op (with any choice folded in), and decline /
//   cancel / the call being cancelled forward nothing and say nothing changed;
// - the prompt names what it is about (the comp's name, the purge's count);
// - nothing is asked when there is nothing to ask (a dry run, an empty purge),
//   but a purge is still re-checked under the lease;
// - a batch with any of the three among its steps asks once, up front;
// - this session's later writes wait behind a pending confirmation (order is
//   kept); reads do not; the prompt gives up before a queued write would;
// - a timeout is a refusal, and only a client answering "method not found"
//   counts as having no prompt — never on the client's message text;
// - a decline or cancel is reported as the client's answer, not as the user's,
//   since some hosts send one without showing anything (issue #313);
// - a timeout or a failed prompt is not called an answer and offers no switch;
// - AE_MCP_SKIP_CONFIRM turns the prompts off only on a plain yes.
//
//   node tests/unit/elicitation.mjs

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";

// The front-desk check below elects a desk, which writes a file in the home
// folder; never the real one.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "ae-mcp-elicit-"));
process.env.USERPROFILE = process.env.HOME;
delete process.env.AE_MCP_SKIP_CONFIRM; // a developer's own switch must not decide these checks

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const dist = (...p) => pathToFileURL(path.join(root, "packages", "mcp-server", "dist", ...p)).href;

const { sourceBundleHash, sourceClientHash } = await import(dist("setup", "panelVersion.js"));

// ---------------------------------------------------------------------------
// Stub bridge. Never port 7777 — a real panel may hold that on this machine.
// ---------------------------------------------------------------------------

/** Every op the stub saw, with its args. */
const seen = [];
const bridge = http.createServer((req, res) => {
  if (req.url === "/health") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, port: 0, bundleLoaded: true, bundleHash: sourceBundleHash(), clientHash: sourceClientHash() }));
    return;
  }
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const { op, args } = JSON.parse(body || "{}");
    if (op === "_live_probe") {
      probes++;
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ ok: true, result: { numItems: 3, ...project } }));
    }
    seen.push({ op, args });
    if (slowNth?.op === op && seen.filter((s) => s.op === op).length === slowNth.n) await slowNth.until;
    const fate = fates[op];
    if (fate && !args.dryRun) {
      delete fates[op];
      if (fate === "drop") return req.socket.destroy();
      if (fate === "garbage") return res.end("<html>");
      await fate;
    }
    if (op === "get_comp" && args.compId === 666) await new Promise((r) => setTimeout(r, 1000));
    if (op === "delete_comp" && args.compId === 777) await new Promise((r) => setTimeout(r, 1500));
    if (op === "set_comp" && args.compId === 99) await new Promise((r) => setTimeout(r, 1000));
    let result = { ok: true, op };
    if (op === "get_comp" && slowRead) await new Promise((r) => setTimeout(r, 800));
    const comps = [
      { id: 10, name: compName, width: 1920, height: 1080, duration: 5, numLayers: 3, ...edits },
      { id: 11, name: otherName, width: 1080, height: 1920, duration: 12.5, numLayers: 1 },
    ].filter((c) => !deleted.has(c.id));
    if (trackDeletes && op === "delete_comp") deleted.add(args.compId);
    if (op === "get_comp") result = comps.find((c) => c.id === args.compId) ?? { id: args.compId, name: compName };
    if (op === "list_comps") result = comps;
    if (chunked && op === "run_batch") result = { jobId: "job-1", async: true, total: args.ops.length, chunkSize: 25, driver: "server" };
    if (chunked && op === "_continue_job") result = { id: "job-1", state: "done", done: 601, total: 601, results: [] };
    if (op === "purge_unused_footage" && args.dryRun) {
      dryRuns++;
      result = stubPurgeEmpty || (purgeEmptyThenOne && dryRuns === 1)
        ? { solidsOnly: true, scanned: 2, inUse: 2, dryRun: true, wouldRemove: [], wouldRemoveCount: 0 }
        : {
            solidsOnly: true, scanned: 3, inUse: 1, dryRun: true,
            wouldRemove: [{ id: 7 + purgeIdShift, name: "Black Solid 1", kind: "solid" }, { id: 8, name: "Red Solid 2", kind: "solid" }]
              .concat(dryRuns > 1 && purgeGrows ? [{ id: 9, name: "Blue Solid 3", kind: "solid" }] : []),
            wouldRemoveCount: dryRuns > 1 && purgeGrows ? 3 : 2,
          };
    }
    if (op === "list_checkpoints") {
      result = { checkpoints: [{ checkpointId: 50, compId: 10, compName: "Hero Title", label: "before easing", createdAt: "2026-10-30 10:00" }], count: 1 };
      if (noCheckpoints) result = { checkpoints: [], count: 0 };
      if (damagedCheckpoint) result = { checkpoints: [{ checkpointId: 50, name: "x", unreadable: true }], count: 1 };
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ok: true, result }));
  });
});
let stubPurgeEmpty = false;
/** The open project, as `_live_probe` reports it. Its reads are counted, not put in `seen`. */
let project = { path: "/p/spot.aep", docId: "xmp.did:1" };
let probes = 0;
/** What happens to the next call of an op: "drop" the socket, answer "garbage", or wait for a promise. */
const fates = {};
/** Holds the n-th call of an op until a promise settles. */
let slowNth = null;
let compName = "Hero Title";
let otherName = "Lower Third";
/** Changes to comp 10 that leave its name alone, and the comps deleted while `trackDeletes` is on. */
let edits = {};
const deleted = new Set();
let trackDeletes = false;
/** Moves one unused solid's id, leaving its name and the count as they were. */
let purgeIdShift = 0;
let noCheckpoints = false;
let damagedCheckpoint = false;
/** When set, get_comp takes 800 ms. */
let slowRead = false;
/** When set, run_batch answers as a chunked job the server drives. */
let chunked = false;
/** When set, the second dry run of a call finds one more unused solid than the first. */
let purgeGrows = false;
/** When set, the first dry run of a call finds nothing and the second finds two solids. */
let purgeEmptyThenOne = false;
let dryRuns = 0;
const wss = new WebSocketServer({ server: bridge, path: "/events" });
await new Promise((r) => bridge.listen(0, "127.0.0.1", r));
const port = bridge.address().port;
assert.notEqual(port, 7777, "must not bind the panel's port");
process.env.AE_MCP_PORT = String(port);

const { createServer } = await import(dist("server.js"));
const { WriteQueue } = await import(dist("bridge", "writeQueue.js"));
const { confirmWithUser, notRunMessage, cannotElicit, confirmTimeoutMs, skipConfirm, CONFIRMED_OPS } = await import(dist("tools", "confirm.js"));
const errors = await import(dist("util", "errors.js"));
const { ConfirmationCodes, CODE_TTL_MS } = await import(dist("tools", "confirmCodes.js"));
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { ElicitRequestSchema, McpError, ErrorCode } = await import("@modelcontextprotocol/sdk/types.js");

/** A connected pair; `answer(params)` is the person, when the client can ask one. */
async function connect(capabilities, answer, opts = {}) {
  const server = createServer(opts);
  const client = new Client({ name: "elicitation-test", version: "0" }, { capabilities });
  if (answer) client.setRequestHandler(ElicitRequestSchema, (req) => answer(req.params));
  const [c, s] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(s), client.connect(c)]);
  return { server, client };
}

let passed = 0;
async function check(name, fn) {
  await fn();
  passed++;
  console.log(`  ok  ${name}`);
}
const text = (res) => res.content.map((c) => c.text).join("\n");
const ops = () => seen.map((s) => s.op);

// ---------------------------------------------------------------------------
// Without the capability: nothing runs until the agent brings back a code (#313).
// ---------------------------------------------------------------------------

const plain = await connect({}, null);
const call = (c, name, args) => c.client.callTool({ name, arguments: args });
/** The code in a "has not run yet" answer, asserting it is one. */
function codeIn(res, tool) {
  assert.equal(res.isError, true, "a call that did not run must not read as a success");
  assert.match(text(res), new RegExp(`^${tool} has not run yet`));
  assert.match(text(res), /Nothing in the After Effects project was changed/);
  const m = text(res).match(/confirmationCode: "([0-9a-f]{8})"/);
  assert.ok(m, `no code in: ${text(res)}`);
  return m[1];
}
/** The ops that change something: everything but the reads made for the question. */
const writes = () => seen.filter((s) => !["get_comp", "list_comps", "list_checkpoints"].includes(s.op) && !s.args.dryRun);
function assertRanNothing(res, why) {
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /was not run/);
  assert.match(text(res), why);
  assert.deepEqual(writes(), [], "something was sent to After Effects");
}

const DESTRUCTIVE = [
  ["delete_comp", { compId: 10 }, {}, /Delete the comp "Hero Title"\?/],
  ["purge_unused_footage", {}, {}, /Remove 2 unused solids.*"Black Solid 1", "Red Solid 2"/],
  ["revert_comp", { checkpointId: 50 }, { saveCurrent: false }, /Revert the comp "Hero Title" to checkpoint "before easing"/],
  ["run_batch", { ops: [{ op: "set_comp", args: { compId: 11, name: "a" } }, { op: "delete_comp", args: { compId: 10 } }] }, {}, /ops\[1\]: delete the comp "Hero Title"/],
  ["run_batch", { ops: [{ op: "run_batch", args: { ops: [{ op: "revert_comp", args: { checkpointId: 50 } }] } }] }, {}, /ops\[0\]\.args\.ops\[0\]: revert the comp "Hero Title" to checkpoint "before easing"/],
];

for (const [name, args, answers, question] of DESTRUCTIVE) {
  await check(`no capability: ${name} ${JSON.stringify(args).slice(0, 40)} changes nothing until its code comes back, then runs once`, async () => {
    seen.length = 0;
    const first = await call(plain, name, args);
    const code = codeIn(first, name);
    assert.deepEqual(writes(), [], "the first call changed something");
    assert.match(text(first), question, "does not say what would happen");
    assert.match(text(first), /Ask them this in the chat/);
    assert.match(text(first), /The server cannot check that you asked/);

    const second = await call(plain, name, { ...args, ...answers, confirmationCode: code });
    assert.equal(second.isError, undefined, text(second));
    assert.deepEqual(writes().map((s) => s.op), [name]);
    assert.ok(!JSON.stringify(seen).includes("confirmationCode"), "the code reached After Effects");
    const { __driver, ...sent } = writes()[0].args;
    assert.deepEqual(sent, { ...args, ...answers });

    seen.length = 0;
    assertRanNothing(await call(plain, name, { ...args, ...answers, confirmationCode: code }), /already been used/);
  });
}

await check("no capability: what needs no question runs at once", async () => {
  seen.length = 0;
  stubPurgeEmpty = true;
  const empty = await call(plain, "purge_unused_footage", {});
  stubPurgeEmpty = false;
  for (const res of [
    empty,
    await call(plain, "purge_unused_footage", { dryRun: true }),
    await call(plain, "revert_comp", { checkpointId: 999 }),
    await call(plain, "run_batch", { ops: [{ op: "create_comp", args: { name: "a" } }, { op: "purge_unused_footage", args: { dryRun: true } }] }),
    await call(plain, "delete_layer", { compId: 10, layerId: 1 }),
  ]) assert.equal(res.isError, undefined, text(res));
});

await check("code: a wrong one, or one for another tool or other arguments, runs nothing and says why", async () => {
  const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  seen.length = 0;
  assertRanNothing(await call(plain, "delete_comp", { compId: 10, confirmationCode: "deadbeef" }), /did not give out that confirmationCode/);
  assertRanNothing(await call(plain, "delete_comp", { compId: 11, confirmationCode: code }), /different arguments/);
  assertRanNothing(await call(plain, "delete_comp", { compId: 10, force: true, confirmationCode: code }), /different arguments/);
  assertRanNothing(await call(plain, "purge_unused_footage", { confirmationCode: code }), /given for delete_comp, not for purge_unused_footage/);
  assertRanNothing(
    await call(plain, "run_batch", { ops: [{ op: "delete_comp", args: { compId: 10 } }], confirmationCode: code }),
    /given for delete_comp, not for run_batch/
  );
  // A slip does not cost the user's answer.
  const ok = await call(plain, "delete_comp", { compId: 10, confirmationCode: code });
  assert.equal(ok.isError, undefined, text(ok));
});

await check("code: a batch whose steps changed is a different batch", async () => {
  const ops1 = [{ op: "delete_comp", args: { compId: 10 } }];
  const code = codeIn(await call(plain, "run_batch", { ops: ops1 }), "run_batch");
  seen.length = 0;
  assertRanNothing(
    await call(plain, "run_batch", { ops: [...ops1, { op: "create_comp", args: { name: "x" } }], confirmationCode: code }),
    /different arguments/
  );
});

await check("code: refused on a batch step at any depth, even where nothing is asked", async () => {
  const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  process.env.AE_MCP_SKIP_CONFIRM = "1";
  const off = await connect({}, null);
  delete process.env.AE_MCP_SKIP_CONFIRM;
  const step = { op: "delete_comp", args: { compId: 10, confirmationCode: code } };
  seen.length = 0;
  for (const c of [plain, off]) {
    for (const ops2 of [[step], [{ op: "run_batch", args: { ops: [step] } }], [{ op: "run_batch", args: { ops: [], confirmationCode: code } }]]) {
      const res = await call(c, "run_batch", { ops: ops2 });
      assert.equal(res.isError, true, text(res));
      assert.match(text(res), /confirmationCode is never given on a step/);
    }
  }
  assert.deepEqual(ops(), []);
  await off.client.close();
});

await check("code: spent without running when what the user was told no longer holds", async () => {
  let code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  seen.length = 0;
  compName = "Somebody Else's Comp";
  assertRanNothing(await call(plain, "delete_comp", { compId: 10, confirmationCode: code }), /has changed since.*Somebody Else's Comp/);
  compName = "Hero Title";
  assertRanNothing(await call(plain, "delete_comp", { compId: 10, confirmationCode: code }), /stopped working when what it described changed/);

  // The same count and the same five names shown, but a different set.
  code = codeIn(await call(plain, "purge_unused_footage", {}), "purge_unused_footage");
  seen.length = 0;
  purgeIdShift = 100;
  const res = await call(plain, "purge_unused_footage", { confirmationCode: code });
  purgeIdShift = 0;
  assertRanNothing(res, /has changed since/);

  code = codeIn(await call(plain, "revert_comp", { checkpointId: 50 }), "revert_comp");
  seen.length = 0;
  noCheckpoints = true;
  const gone = await call(plain, "revert_comp", { checkpointId: 50, saveCurrent: false, confirmationCode: code });
  noCheckpoints = false;
  assertRanNothing(gone, /no longer holds/);
});

await check("code: revert asks about saveCurrent, and the answer has to be spelt out", async () => {
  const first = await call(plain, "revert_comp", { checkpointId: 50 });
  const code = codeIn(first, "revert_comp");
  assert.match(text(first), /save the comp's current state first/);
  seen.length = 0;
  assertRanNothing(await call(plain, "revert_comp", { checkpointId: 50, confirmationCode: code }), /does not say what the user chose for saveCurrent/);
  const ok = await call(plain, "revert_comp", { checkpointId: 50, saveCurrent: true, confirmationCode: code });
  assert.equal(ok.isError, undefined, text(ok));
  assert.deepEqual(writes()[0].args, { checkpointId: 50, saveCurrent: true });
});

await check("code: two calls racing on one code run once", async () => {
  const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  seen.length = 0;
  const both = await Promise.all([1, 2].map(() => call(plain, "delete_comp", { compId: 10, confirmationCode: code })));
  assert.equal(both.filter((r) => r.isError).length, 1);
  assert.equal(writes().length, 1);
});

await check("code: expiry, supersession and withdrawal, on a clock of its own", async () => {
  let t = 1_000;
  const c = new ConfirmationCodes(() => t);
  const told = { message: "Delete?" };
  const a = c.issue("delete_comp", { compId: 1 }, told);
  assert.match(c.problem("delete_comp", { compId: 1 }, a, t + CODE_TTL_MS + 1).why, /expired; each one lasts 10 minutes/);
  assert.match(c.redeem("delete_comp", { compId: 1 }, a, told, t + CODE_TTL_MS + 1).why, /expired/);
  assert.equal(c.problem("delete_comp", { compId: 1 }, a, t + CODE_TTL_MS), null);
  const b = c.issue("delete_comp", { compId: 1 }, told);
  assert.match(c.problem("delete_comp", { compId: 1 }, a, t).why, /replaced by a newer one/);
  c.withdraw("delete_comp", { compId: 1 });
  assert.match(c.redeem("delete_comp", { compId: 1 }, b, told, t).why, /withdrawn/);
  const d = c.issue("run_batch", { ops: [{ op: "x", args: { a: 1, b: 2 } }] }, told);
  assert.equal(c.redeem("run_batch", { ops: [{ args: { b: 2, a: 1 }, op: "x" }] }, d, told, t), null, "key order is not a difference");
});

await check("code: a chunked batch asks first, then runs without the code reaching any chunk", async () => {
  const big = { ops: [...Array.from({ length: 600 }, () => ({ op: "create_comp", args: { name: "n" } })), { op: "delete_comp", args: { compId: 10 } }] };
  seen.length = 0;
  const code = codeIn(await call(plain, "run_batch", big), "run_batch");
  assert.deepEqual(ops(), ["list_comps"]);
  chunked = true;
  const res = await call(plain, "run_batch", { ...big, confirmationCode: code });
  assert.equal(res.isError, undefined, text(res));
  const { jobId } = JSON.parse(res.content[0].text);
  await call(plain, "await_job", { jobId });
  chunked = false;
  assert.ok(ops().includes("_continue_job"), `no chunk ran: ${ops()}`);
  assert.equal(ops().filter((o) => o === "run_batch").length, 1);
  assert.ok(!JSON.stringify(seen).includes("confirmationCode"));
});

await check("code: a failed read keeps the code, and the refusal says nothing was sent", async () => {
  const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  seen.length = 0;
  slowRead = true;
  process.env.AE_MCP_OP_TIMEOUT_MS = "200";
  const res = await call(plain, "delete_comp", { compId: 10, confirmationCode: code });
  delete process.env.AE_MCP_OP_TIMEOUT_MS;
  slowRead = false;
  assertRanNothing(res, /Nothing that changes the project was sent/);
  await new Promise((r) => setTimeout(r, 900));
  const ok = await call(plain, "delete_comp", { compId: 10, confirmationCode: code });
  assert.equal(ok.isError, undefined, text(ok));
});

await check("AE_MCP_SKIP_CONFIRM: a client with no prompt is not asked either, and a stray code is dropped", async () => {
  process.env.AE_MCP_SKIP_CONFIRM = "1";
  const off = await connect({}, null);
  delete process.env.AE_MCP_SKIP_CONFIRM;
  seen.length = 0;
  for (const [name, args] of DESTRUCTIVE) {
    const res = await call(off, name, { ...args, confirmationCode: "deadbeef" });
    assert.equal(res.isError, undefined, text(res));
  }
  assert.deepEqual(ops(), DESTRUCTIVE.map(([name]) => name), "something was pre-read");
  assert.ok(!JSON.stringify(seen).includes("confirmationCode"));
  await off.client.close();
});

await check("read-only mode refuses before any question, code or not", async () => {
  const ro = await connect({}, null, { policy: { readOnly: true, runJsx: true } });
  seen.length = 0;
  for (const [name, args] of DESTRUCTIVE) {
    for (const extra of [{}, { confirmationCode: "deadbeef" }]) {
      const res = await call(ro, name, { ...args, ...extra });
      assert.equal(res.isError, true);
      assert.doesNotMatch(text(res), /has not run yet|confirmationCode:/, text(res));
    }
  }
  assert.deepEqual(ops(), []);
  await ro.client.close();
});

await check("the refusal uses the words the Claude desktop app reconnects a Code session on", async () => {
  const res = await call(plain, "delete_comp", { compId: 10 });
  // Copied from app 20.12914.0; a miss costs the prompt, not safety.
  assert.match(text(res), /client (?:does not support|must be configured with) (?:["\w-]+ )?elicitation/i);
});

// ---------------------------------------------------------------------------
// With it.
// ---------------------------------------------------------------------------

let reply = { action: "accept", content: {} };
const prompts = [];
let hold = null; // when set, the person takes this long
const asked = await connect({ elicitation: {} }, async (params) => {
  prompts.push(params);
  if (hold) await hold;
  return typeof reply === "function" ? reply(params) : reply;
});

await check("accept: delete_comp asks, naming the comp, then runs", async () => {
  seen.length = 0;
  prompts.length = 0;
  reply = { action: "accept", content: {} };
  const res = await asked.client.callTool({ name: "delete_comp", arguments: { compId: 10, force: true } });
  assert.equal(res.isError, undefined, text(res));
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].message, /"Hero Title"/);
  assert.match(prompts[0].message, /precomp layers/, "force is spelt out");
  assert.deepEqual(ops(), ["get_comp", "list_comps", "get_comp", "list_comps", "delete_comp"], "asked, re-read under the lease, sent");
  assert.deepEqual(seen.at(-1).args, { compId: 10, force: true });
});

for (const action of ["decline", "cancel"]) {
  await check(`${action}: delete_comp is not run and says nothing changed`, async () => {
    seen.length = 0;
    reply = { action };
    const res = await asked.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
    assert.equal(res.isError, true, "a refusal must never read as a success");
    assert.match(text(res), /was not run/);
    assert.match(text(res), /Nothing in the After Effects project was changed/);
    assert.ok(!ops().includes("delete_comp"), `delete_comp reached the bridge: ${ops()}`);
  });
}

for (const action of ["decline", "cancel"]) {
  await check(`${action}: the refusal does not claim to know the user answered (#313)`, async () => {
    for (const [name, args] of [
      ["delete_comp", { compId: 10 }],
      ["purge_unused_footage", {}],
      ["revert_comp", { checkpointId: 50 }],
      ["run_batch", { ops: [{ op: "delete_comp", args: { compId: 10 } }] }],
    ]) {
      seen.length = 0;
      reply = { action };
      const res = await asked.client.callTool({ name, arguments: args });
      assert.equal(res.isError, true);
      assert.ok(!seen.some((s) => s.op === name && !s.args.dryRun), `${name} reached the bridge: ${ops()}`);
      assert.doesNotMatch(text(res), /the user (declined|dismissed)/, "claims an answer nobody may have given");
      assert.match(text(res), new RegExp(`the app answered "${action}" to the confirmation prompt, \\d+ ms after`));
      if (action === "decline") {
        assert.match(text(res), /cannot tell that from the user's own no/);
        assert.match(text(res), /If they saw it, that was their answer/);
      } else {
        // The spec's cancel is a dismissal without a choice.
        assert.doesNotMatch(text(res), /own no|that was their answer/, "calls a closed prompt an answer");
        assert.match(text(res), /closed it without choosing, which is neither a yes nor a no/);
      }
      assert.match(text(res), /a hook or policy they set up, leave it in place/);
      assert.match(text(res), new RegExp(`do not call ${name} again or do the same thing another way unless they ask you to`));
      assert.match(text(res), /ask whether they saw a prompt/);
      assert.match(text(res), /update the app first[\s\S]*Only if it still never appears[\s\S]*AE_MCP_SKIP_CONFIRM=1/);
    }
  });
}

const prompt = { message: "Delete?", requestedSchema: { type: "object", properties: {} } };

/** Neither is the user's answer nor an app answering by itself, so neither may say so or offer the switch. */
function assertNotAnAnswer(message, tool) {
  assert.match(message, /Nothing in the After Effects project was changed/);
  assert.doesNotMatch(message, /AE_MCP_SKIP_CONFIRM/, "offers to remove the prompt over something else");
  assert.doesNotMatch(message, /that was their answer/);
  assert.doesNotMatch(message, /never showed them|answer this prompt themselves/);
  assert.match(message, new RegExp(`call ${tool} again only when they ask you to`), "a retry the user asks for must be allowed");
}

await check("no answer in time: says the user may be away, not that the app hid the prompt", async () => {
  const waitForAbort = (_p, sig) => new Promise((_, rej) => sig.addEventListener("abort", () => rej(new Error("aborted"))));
  const out = await confirmWithUser("delete_comp", { compId: 1 }, prompt, waitForAbort, undefined, undefined, 50);
  assert.equal(out.proceed, false);
  assert.match(out.message, /nobody answered/);
  assert.match(out.message, /not a no: the user may be away/);
  assertNotAnAnswer(out.message, "delete_comp");
});

await check("a yes that fails the schema check is not reported as the user's no", async () => {
  seen.length = 0;
  reply = { action: "accept", content: { saveCurrent: "yes" } };
  const res = await asked.client.callTool({ name: "revert_comp", arguments: { checkpointId: 50 } });
  assert.equal(res.isError, true, text(res));
  assert.ok(!ops().includes("revert_comp"));
  assert.match(text(res), /the confirmation prompt failed/);
  assert.match(text(res), /they may have answered yes or no/);
  assertNotAnAnswer(text(res), "revert_comp");
});

await check("AE_MCP_SKIP_CONFIRM: nothing is asked or pre-read, even on a client that would decline", async () => {
  process.env.AE_MCP_SKIP_CONFIRM = "1";
  const off = await connect({ elicitation: {} }, () => { prompts.push("asked"); return { action: "decline" }; });
  delete process.env.AE_MCP_SKIP_CONFIRM;
  seen.length = 0;
  prompts.length = 0;
  for (const [name, args] of [["delete_comp", { compId: 10 }], ["purge_unused_footage", {}], ["revert_comp", { checkpointId: 50 }]]) {
    const res = await off.client.callTool({ name, arguments: args });
    assert.equal(res.isError, undefined, text(res));
  }
  assert.equal(prompts.length, 0);
  assert.deepEqual(ops(), ["delete_comp", "purge_unused_footage", "revert_comp"]);
  await off.client.close();
});

await check("AE_MCP_SKIP_CONFIRM: only a plain yes turns the prompts off", async () => {
  for (const v of ["1", "true", " YES ", "on"]) assert.equal(skipConfirm({ AE_MCP_SKIP_CONFIRM: v }), true, v);
  for (const v of [undefined, "", "0", "false", "no", "off", "enabled", "2", "${user_config.skip_confirm}"]) {
    assert.equal(skipConfirm({ AE_MCP_SKIP_CONFIRM: v }), false, String(v));
  }
  process.env.AE_MCP_SKIP_CONFIRM = "enabled";
  const still = await connect({ elicitation: {} }, () => ({ action: "decline" }));
  delete process.env.AE_MCP_SKIP_CONFIRM;
  seen.length = 0;
  const res = await still.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
  assert.equal(res.isError, true, "an unrecognised value dropped the prompt");
  assert.deepEqual(ops(), ["get_comp", "list_comps"]);
  await still.client.close();
});

await check("purge: the prompt counts and names what would go; decline removes nothing", async () => {
  seen.length = 0;
  prompts.length = 0;
  reply = { action: "decline" };
  const res = await asked.client.callTool({ name: "purge_unused_footage", arguments: {} });
  assert.equal(res.isError, true);
  assert.match(prompts[0].message, /Remove 2 unused solids/);
  assert.match(prompts[0].message, /"Black Solid 1"/);
  assert.deepEqual(seen.map((s) => [s.op, s.args.dryRun === true]), [["purge_unused_footage", true]], "only the dry run ran");
});

await check("purge: nothing to remove, or a dry run, asks nothing", async () => {
  seen.length = 0;
  prompts.length = 0;
  reply = { action: "decline" }; // would refuse if asked
  stubPurgeEmpty = true;
  const empty = await asked.client.callTool({ name: "purge_unused_footage", arguments: {} });
  stubPurgeEmpty = false;
  const dry = await asked.client.callTool({ name: "purge_unused_footage", arguments: { dryRun: true } });
  assert.equal(empty.isError, undefined, text(empty));
  assert.equal(dry.isError, undefined, text(dry));
  assert.equal(prompts.length, 0);
});

await check("revert: the saveCurrent choice is offered and folded into the call", async () => {
  seen.length = 0;
  prompts.length = 0;
  reply = { action: "accept", content: { saveCurrent: true } };
  const res = await asked.client.callTool({ name: "revert_comp", arguments: { checkpointId: 50 } });
  assert.equal(res.isError, undefined, text(res));
  assert.match(prompts[0].message, /"before easing"/);
  assert.equal(prompts[0].requestedSchema.properties.saveCurrent.type, "boolean");
  assert.equal(prompts[0].requestedSchema.properties.saveCurrent.default, false);
  const revert = seen.find((s) => s.op === "revert_comp");
  assert.equal(revert.args.saveCurrent, true);
});

await check("revert: a checkpoint the pre-read does not know is left to the tool's own refusal", async () => {
  seen.length = 0;
  prompts.length = 0;
  await asked.client.callTool({ name: "revert_comp", arguments: { checkpointId: 999 } });
  assert.equal(prompts.length, 0);
  assert.deepEqual(ops(), ["list_checkpoints", "revert_comp"]);
});

await check("other tools never ask", async () => {
  prompts.length = 0;
  await asked.client.callTool({ name: "delete_layer", arguments: { compId: 10, layerId: 1 } });
  assert.equal(prompts.length, 0);
  assert.deepEqual([...CONFIRMED_OPS].sort(), ["delete_comp", "purge_unused_footage", "revert_comp"]);
});

await check("a later write from the same session waits behind a pending confirmation", async () => {
  seen.length = 0;
  reply = { action: "accept", content: {} };
  let release;
  hold = new Promise((r) => (release = r));
  const pending = asked.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
  while (!seen.some((s) => s.op === "get_comp")) await new Promise((r) => setTimeout(r, 5));
  let laterDone = false;
  const later = asked.client.callTool({ name: "set_comp", arguments: { compId: 11, name: "x" } }).then((r) => { laterDone = true; return r; });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(laterDone, false, "a write issued after the confirmed call ran while the prompt was open");
  assert.ok(!ops().includes("set_comp"));
  release();
  hold = null;
  const [res, other] = await Promise.all([pending, later]);
  assert.equal(res.isError, undefined, text(res));
  assert.equal(other.isError, undefined, text(other));
  assert.deepEqual(writes().map((s) => s.op), ["delete_comp", "set_comp"], "the agent's order was not kept");
});

await check("reads are not held by a pending confirmation", async () => {
  seen.length = 0;
  let release;
  hold = new Promise((r) => (release = r));
  const pending = asked.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
  while (!seen.some((s) => s.op === "get_comp")) await new Promise((r) => setTimeout(r, 5));
  const read = await Promise.race([
    asked.client.callTool({ name: "list_comps", arguments: {} }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("a read waited behind an open prompt")), 2000)),
  ]);
  assert.equal(read.isError, undefined, text(read));
  release();
  hold = null;
  await pending;
});

await check("purge: refused, nothing removed, when the unused set changed after the user approved it", async () => {
  seen.length = 0;
  dryRuns = 0;
  purgeGrows = true;
  reply = { action: "accept", content: {} };
  const res = await asked.client.callTool({ name: "purge_unused_footage", arguments: {} });
  purgeGrows = false;
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /changed after the user confirmed/);
  assert.match(text(res), /Nothing in the After Effects project was changed/);
  assert.ok(!seen.some((s) => s.op === "purge_unused_footage" && !s.args.dryRun), "the real purge was sent");
});

await check("purge: the same set at write time is purged", async () => {
  seen.length = 0;
  dryRuns = 0;
  reply = { action: "accept", content: {} };
  const res = await asked.client.callTool({ name: "purge_unused_footage", arguments: {} });
  assert.equal(res.isError, undefined, text(res));
  assert.deepEqual(seen.map((s) => [s.op, !!s.args.dryRun]), [
    ["purge_unused_footage", true], ["purge_unused_footage", true], ["purge_unused_footage", false],
  ]);
});

await check("an answer that fails the prompt's schema is a refusal, not a run without the choice", async () => {
  seen.length = 0;
  reply = { action: "accept", content: { saveCurrent: "yes" } };
  const res = await asked.client.callTool({ name: "revert_comp", arguments: { checkpointId: 50 } });
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /was not run/);
  assert.ok(!ops().includes("revert_comp"), `revert_comp reached the bridge: ${ops()}`);
});

await check("a pre-read that times out says no write was sent, not that one may still land", async () => {
  seen.length = 0;
  prompts.length = 0;
  process.env.AE_MCP_OP_TIMEOUT_MS = "200";
  const res = await asked.client.callTool({ name: "delete_comp", arguments: { compId: 666 } });
  delete process.env.AE_MCP_OP_TIMEOUT_MS;
  assert.equal(res.isError, true);
  assert.match(text(res), /delete_comp was not run/);
  assert.match(text(res), /Nothing that changes the project was sent/);
  assert.doesNotMatch(text(res), /may still/i);
  assert.doesNotMatch(text(res), /re-send/i);
  assert.equal(prompts.length, 0);
  await new Promise((r) => setTimeout(r, 1000)); // let the stub finish the slow read
});

const destructiveBatch = {
  ops: [
    { op: "create_comp", args: { name: "tmp" } },
    { op: "run_batch", args: { ops: [{ op: "delete_comp", args: { compId: 10, force: true } }] } },
    { op: "purge_unused_footage", args: {} },
  ],
};

await check("batch: a destructive step anywhere asks once, listing the steps; decline runs nothing", async () => {
  seen.length = 0;
  prompts.length = 0;
  reply = { action: "decline" };
  const res = await asked.client.callTool({ name: "run_batch", arguments: destructiveBatch });
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /run_batch was not run/);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0].message, /batch of 3 steps/);
  assert.match(prompts[0].message, /ops\[1\]\.args\.ops\[0\]: delete the comp "Hero Title" and the precomp/);
  assert.match(prompts[0].message, /ops\[2\]: remove whatever solids are unused/);
  assert.deepEqual(writes(), [], `something reached the bridge: ${ops()}`);
});

await check("batch: accept runs the batch as sent", async () => {
  seen.length = 0;
  reply = { action: "accept", content: {} };
  const res = await asked.client.callTool({ name: "run_batch", arguments: destructiveBatch });
  assert.equal(res.isError, undefined, text(res));
  assert.deepEqual(writes().map((s) => s.op), ["run_batch"]);
});

await check("batch: nothing destructive (or only a dry-run purge) asks nothing", async () => {
  prompts.length = 0;
  reply = { action: "decline" };
  const res = await asked.client.callTool({
    name: "run_batch",
    arguments: { ops: [{ op: "create_comp", args: { name: "a" } }, { op: "purge_unused_footage", args: { dryRun: true } }] },
  });
  assert.equal(res.isError, undefined, text(res));
  assert.equal(prompts.length, 0);
});

await check("a timeout after a prompt does not count the person's answering time as earlier steps", async () => {
  seen.length = 0;
  reply = { action: "accept", content: {} };
  let release;
  hold = new Promise((r) => (release = r));
  setTimeout(() => release(), 900);
  process.env.AE_MCP_OP_TIMEOUT_MS = "300";
  const res = await asked.client.callTool({ name: "delete_comp", arguments: { compId: 777 } });
  delete process.env.AE_MCP_OP_TIMEOUT_MS;
  hold = null;
  assert.equal(res.isError, true);
  assert.match(text(res), /did not answer/);
  assert.doesNotMatch(text(res), /earlier steps/, text(res));
  await new Promise((r) => setTimeout(r, 1500)); // let the stub finish the slow delete
});

await check("purge: nothing unused when checked, something unused under the lease — refused, not purged unasked", async () => {
  seen.length = 0;
  prompts.length = 0;
  dryRuns = 0;
  purgeEmptyThenOne = true;
  const res = await asked.client.callTool({ name: "purge_unused_footage", arguments: {} });
  purgeEmptyThenOne = false;
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /never asked/);
  assert.equal(prompts.length, 0);
  assert.ok(!seen.some((s) => s.op === "purge_unused_footage" && !s.args.dryRun), "the real purge was sent");
});

for (const [label, thrown] of [
  ["an McpError", () => new McpError(ErrorCode.InternalError, "Client does not support form elicitation.")],
  ["a plain Error", () => new Error("Client does not support form elicitation.")],
]) {
  await check(`a client error (${label}) whose text says "does not support elicitation" is a refusal`, async () => {
    seen.length = 0;
    reply = () => { throw thrown(); };
    const res = await asked.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
    reply = { action: "accept", content: {} };
    assert.equal(res.isError, true, text(res));
    assert.ok(!ops().includes("delete_comp"), `delete_comp ran unasked: ${ops()}`);
    assert.ok((text(res).match(/MCP error -32603:/g) ?? []).length <= 1, `the error prefix repeats: ${text(res)}`);
  });
}

await check("a client answering method-not-found is asked through the agent, with a code", async () => {
  seen.length = 0;
  reply = () => { throw new McpError(ErrorCode.MethodNotFound, "nope"); };
  const code = codeIn(await call(asked, "delete_comp", { compId: 10 }), "delete_comp");
  assert.deepEqual(ops(), ["get_comp", "list_comps"]);
  assertRanNothing(await call(asked, "delete_comp", { compId: 10, confirmationCode: "deadbeef" }), /did not give out/);
  const res = await call(asked, "delete_comp", { compId: 10, confirmationCode: code });
  reply = { action: "accept", content: {} };
  assert.equal(res.isError, undefined, text(res));
  assert.equal(writes().length, 1);
});

for (const [label, answer] of [
  ["a decline", { action: "decline" }],
  ["a cancel", { action: "cancel" }],
  ["a failed prompt", () => { throw new McpError(ErrorCode.InternalError, "broken"); }],
]) {
  await check(`a live code never overrides ${label}, then or later`, async () => {
    const notFound = () => { throw new McpError(ErrorCode.MethodNotFound, "nope"); };
    reply = notFound;
    const code = codeIn(await call(asked, "delete_comp", { compId: 10 }), "delete_comp");
    seen.length = 0;
    prompts.length = 0;
    reply = answer;
    const res = await call(asked, "delete_comp", { compId: 10, confirmationCode: code });
    assert.equal(prompts.length, 1, "the prompt was skipped");
    assertRanNothing(res, /confirmation prompt/);
    assert.doesNotMatch(text(res), /confirmationCode/, "a refused prompt hands out a code");
    reply = notFound;
    const later = await call(asked, "delete_comp", { compId: 10, confirmationCode: code });
    reply = { action: "accept", content: {} };
    assertRanNothing(later, /withdrawn/);
  });
}

await check("a live code never overrides a prompt nobody answered", async () => {
  let mode = "missing";
  process.env.AE_MCP_WRITE_QUEUE_WAIT_MS = "1200";
  const c = await connect({ elicitation: {} }, () => {
    if (mode === "missing") throw new McpError(ErrorCode.MethodNotFound, "nope");
    return new Promise(() => {});
  });
  delete process.env.AE_MCP_WRITE_QUEUE_WAIT_MS;
  const code = codeIn(await call(c, "delete_comp", { compId: 10 }), "delete_comp");
  mode = "silent";
  seen.length = 0;
  assertRanNothing(await call(c, "delete_comp", { compId: 10, confirmationCode: code }), /nobody answered/);
  await c.client.close();
});

await check("a client that shows prompts: a made-up code changes nothing, the prompt still decides", async () => {
  seen.length = 0;
  prompts.length = 0;
  reply = { action: "accept", content: {} };
  const res = await call(asked, "delete_comp", { compId: 10, confirmationCode: "deadbeef" });
  assert.equal(res.isError, undefined, text(res));
  assert.equal(prompts.length, 1);
  assert.deepEqual(writes().map((s) => s.args), [{ compId: 10 }]);
});

// ---------------------------------------------------------------------------
// The second review of #316: stopping, naming the right thing, unknown outcomes.
// ---------------------------------------------------------------------------

/** Wait until the stub has seen `n` calls of `op`. */
const sawCalls = async (op, n) => {
  for (const until = Date.now() + 5000; seen.filter((s) => s.op === op).length < n; await new Promise((r) => setTimeout(r, 5))) {
    assert.ok(Date.now() < until, `call ${n} of ${op} never came: ${ops()}`);
  }
};
const gate = () => { let open; const p = new Promise((r) => (open = r)); return { p, open }; };

for (const [label, c, name, args, readOp] of [
  ["code path, delete_comp", plain, "delete_comp", { compId: 10 }, "get_comp"],
  ["code path, run_batch", plain, "run_batch", { ops: [{ op: "delete_comp", args: { compId: 10 } }] }, "list_comps"],
  ["prompt path, delete_comp", asked, "delete_comp", { compId: 10 }, "get_comp"],
  ["prompt path, revert_comp", asked, "revert_comp", { checkpointId: 50 }, "list_checkpoints"],
  ["prompt path, a purge with nothing to ask about", asked, "purge_unused_footage", {}, "purge_unused_footage"],
]) {
  await check(`stop during the re-read under the lease sends nothing (${label})`, async () => {
    reply = { action: "accept", content: {} };
    const extra = c === plain ? { confirmationCode: codeIn(await call(plain, name, args), name) } : {};
    seen.length = 0;
    stubPurgeEmpty = name === "purge_unused_footage";
    const g = gate();
    const nth = c === plain ? 1 : 2; // the prompt path has already read it once to ask
    if (nth === 1) fates[readOp] = g.p;
    else slowNth = { op: readOp, n: 2, until: g.p };
    const ac = new AbortController();
    const pending = c.client.callTool({ name, arguments: { ...args, ...extra } }, undefined, { signal: ac.signal }).then(() => {}, () => {});
    await sawCalls(readOp, nth);
    ac.abort();
    await pending;
    await new Promise((r) => setTimeout(r, 30));
    g.open();
    // A later write only gets its turn once the stopped call has let go.
    await call(c, "set_comp", { compId: 11, name: "after" });
    stubPurgeEmpty = false;
    slowNth = null;
    assert.deepEqual(writes().map((s) => s.op), ["set_comp"], "the stopped call still ran");
    if (c === plain) {
      seen.length = 0;
      assertRanNothing(await call(plain, name, { ...args, ...extra }), /withdrawn when the call using it was stopped/);
    }
  });
}

for (const [label, c] of [["prompt", asked], ["code", plain]]) {
  await check(`revert names the comp it will overwrite, and the checkpoint apart from it (${label})`, async () => {
    compName = "Client Final";
    reply = { action: "decline" };
    prompts.length = 0;
    seen.length = 0;
    const res = await call(c, "revert_comp", { checkpointId: 50, compId: 10 });
    compName = "Hero Title";
    const said = c === asked ? prompts[0].message : text(res);
    assert.match(said, /Revert the comp "Client Final" to checkpoint "before easing"/);
    assert.match(said, /taken when the comp was called "Hero Title"/);
    assert.equal(seen.find((s) => s.op === "get_comp").args.compId, 10);
  });
}

await check("revert: refused when the comp to overwrite is renamed after the question, by code and by prompt", async () => {
  const args = { checkpointId: 50, compId: 10, saveCurrent: false };
  const code = codeIn(await call(plain, "revert_comp", args), "revert_comp");
  seen.length = 0;
  compName = "Client Final";
  assertRanNothing(await call(plain, "revert_comp", { ...args, confirmationCode: code }), /has changed since.*Client Final/);
  compName = "Hero Title";
  reply = () => { compName = "Client Final"; return { action: "accept", content: {} }; };
  const res = await call(asked, "revert_comp", args);
  compName = "Hero Title";
  reply = { action: "accept", content: {} };
  assertRanNothing(res, /has changed since.*Client Final/);
});

await check("revert: says so when the checkpoint is not kept", async () => {
  assert.match(text(await call(plain, "revert_comp", { checkpointId: 50, keepCheckpoint: false })), /The checkpoint itself is deleted afterwards/);
  assert.doesNotMatch(text(await call(plain, "revert_comp", { checkpointId: 50 })), /deleted afterwards/);
});

for (const [label, arrange] of [
  ["a timeout", () => { process.env.AE_MCP_OP_TIMEOUT_MS = "200"; const g = gate(); fates.delete_comp = g.p; return g.open; }],
  ["a dropped connection", () => { fates.delete_comp = "drop"; return () => {}; }],
  ["an answer that cannot be read", () => { fates.delete_comp = "garbage"; return () => {}; }],
]) {
  await check(`reusing a code after ${label} does not claim nothing was changed`, async () => {
    const args = { compId: 10 };
    const code = codeIn(await call(plain, "delete_comp", args), "delete_comp");
    const done = arrange();
    const first = await call(plain, "delete_comp", { ...args, confirmationCode: code });
    delete process.env.AE_MCP_OP_TIMEOUT_MS;
    done();
    assert.equal(first.isError, true);
    seen.length = 0;
    const again = await call(plain, "delete_comp", { ...args, confirmationCode: code });
    assert.equal(again.isError, true);
    assert.match(text(again), /may have taken effect, or may still/);
    assert.match(text(again), /Read the project back first/);
    assert.doesNotMatch(text(again), /was not run|Nothing in the After Effects project was changed/);
    assert.deepEqual(ops(), []);
  });
}

await check("a code used by a call that was stopped while After Effects ran it is an unknown outcome too", async () => {
  const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  seen.length = 0;
  const g = gate();
  fates.delete_comp = g.p;
  const ac = new AbortController();
  const pending = plain.client.callTool({ name: "delete_comp", arguments: { compId: 10, confirmationCode: code } }, undefined, { signal: ac.signal }).then(() => {}, () => {});
  await sawCalls("delete_comp", 1);
  ac.abort();
  await pending;
  g.open();
  await call(plain, "set_comp", { compId: 11, name: "after" });
  assert.match(text(await call(plain, "delete_comp", { compId: 10, confirmationCode: code })), /may have taken effect/);
});

await check("settle: a code comes back only on proof that nothing was sent", async () => {
  const told = { message: "Delete?" };
  const args = { compId: 1 };
  const fate = (error, delivered = true) => {
    const c = new ConfirmationCodes(() => 0);
    const code = c.issue("delete_comp", args, told);
    assert.equal(c.redeem("delete_comp", args, code, told, 0), null);
    c.settle(code, delivered, error);
    return c.problem("delete_comp", args, code, 0);
  };
  const refused = new errors.BridgeUnreachableError(1, Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }));
  const broken = new errors.BridgeUnreachableError(1, Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "EPIPE" }) }));
  for (const e of [refused, broken, new errors.BridgeAuthError(1, true), new errors.DeskPlaceLostError("delete_comp", "gone"), new errors.DeskRefusedError("too large")]) {
    assert.equal(fate(e), null, `${e.name}: the code was lost though nothing was sent`);
    assert.match(fate(e, false).why, /stopped/);
  }
  const unknownCause = new errors.BridgeUnreachableError(1, new TypeError("fetch failed"));
  for (const e of [unknownCause, new errors.BridgeUnreachableError(1), new errors.BridgeTimeoutError(1, 5), new errors.BridgeResetError(1, "delete_comp"), new errors.FrontDeskLostError(1, "delete_comp"), new Error("?")]) {
    assert.equal(fate(e).landed, "unknown", `${e.name}: claims to know`);
  }
  assert.match(fate(undefined).why, /already been used/);
  assert.match(fate(new errors.AeError("No comp with id 1")).why, /already been used/);
});

await check("a panel lost between the re-read and the forward leaves the code usable", async () => {
  const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  // The bridge refuses the connection the moment the re-read has answered.
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) =>
    /"op":"delete_comp"/.test(String(init?.body))
      ? Promise.reject(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }))
      : realFetch(url, init);
  const lost = await call(plain, "delete_comp", { compId: 10, confirmationCode: code });
  globalThis.fetch = realFetch;
  assert.match(text(lost), /Cannot reach the After Effects panel/);
  const ok = await call(plain, "delete_comp", { compId: 10, confirmationCode: code });
  assert.equal(ok.isError, undefined, text(ok));
});

await check("a refusal never ends in two full stops, and a withdrawn code is not called answered", async () => {
  assert.doesNotMatch(notRunMessage("x", "It can be undone with Edit > Undo."), /\.\./);
  const c = new ConfirmationCodes(() => 0);
  const code = c.issue("delete_comp", { compId: 1 }, { message: "Delete?" });
  c.withdraw("delete_comp", { compId: 1 });
  assert.doesNotMatch(c.problem("delete_comp", { compId: 1 }, code, 0).why, /answered/);
});

await check("spelling out a default is the same call, so refusing one withdraws the other's code", async () => {
  const c = new ConfirmationCodes(() => 0);
  for (const [tool, bare, spelt] of [
    ["delete_comp", { compId: 1 }, { compId: 1, force: false, purgeUnusedSolids: false }],
    ["purge_unused_footage", {}, { solidsOnly: true, dryRun: false }],
    ["revert_comp", { checkpointId: 1, saveCurrent: false }, { checkpointId: 1, saveCurrent: false, keepCheckpoint: true }],
    ["run_batch", { ops: [{ op: "delete_comp", args: { compId: 1 } }] }, { ops: [{ op: "delete_comp", args: { compId: 1, force: false } }], transactional: true }],
  ]) {
    const code = c.issue(tool, bare, { message: "?" });
    assert.equal(c.problem(tool, spelt, code, 0), null, tool);
    c.withdraw(tool, spelt);
    assert.match(c.problem(tool, bare, code, 0).why, /withdrawn/, tool);
  }
  const code = c.issue("delete_comp", { compId: 1 }, { message: "?" });
  assert.match(c.problem("delete_comp", { compId: 1, force: true }, code, 0).why, /different arguments/);
});

await check("another project opened since, with the same comp id and name: refused, by code and by prompt", async () => {
  const here = project;
  for (const [name, args, answers] of DESTRUCTIVE) {
    project = here;
    const code = codeIn(await call(plain, name, args), name);
    seen.length = 0;
    project = { path: "/p/other.aep", docId: "xmp.did:2" };
    assertRanNothing(await call(plain, name, { ...args, ...answers, confirmationCode: code }), /a different project is open/);
    project = here;
    reply = () => { project = { path: "/p/other.aep", docId: "xmp.did:2" }; return { action: "accept", content: {} }; };
    assertRanNothing(await call(asked, name, args), /a different project is open/);
  }
  reply = { action: "accept", content: {} };
  // A first save is the same document with a path at last.
  project = { path: null, docId: "xmp.did:3" };
  const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  project = { path: "/p/new.aep", docId: "xmp.did:3" };
  const ok = await call(plain, "delete_comp", { compId: 10, confirmationCode: code });
  project = here;
  assert.equal(ok.isError, undefined, text(ok));
  assert.ok(probes > 0);
});

await check("batch: a comp renamed after the question, even past the ten steps shown, stops the whole batch", async () => {
  const many = { ops: [...Array.from({ length: 11 }, () => ({ op: "delete_comp", args: { compId: 11 } })), { op: "delete_comp", args: { compId: 10 } }] };
  const first = await call(plain, "run_batch", many);
  const code = codeIn(first, "run_batch");
  assert.match(text(first), /delete the comp "Lower Third"/);
  assert.doesNotMatch(text(first), /Hero Title/, "the twelfth step is past what is shown");
  seen.length = 0;
  compName = "Client Final";
  const res = await call(plain, "run_batch", { ...many, confirmationCode: code });
  compName = "Hero Title";
  assertRanNothing(res, /has changed since/);
});

// ---------------------------------------------------------------------------
// The third review of #316.
// ---------------------------------------------------------------------------

for (const [label, c] of [["prompt", asked], ["code", plain]]) {
  await check(`revert: a renamed comp without compId is not asked about; the tool's own refusal is the answer (${label})`, async () => {
    reply = { action: "accept", content: {} };
    prompts.length = 0;
    seen.length = 0;
    compName = "Client Final";
    const res = await call(c, "revert_comp", { checkpointId: 50 });
    compName = "Hero Title";
    assert.equal(prompts.length, 0);
    assert.doesNotMatch(text(res), /has not run yet/);
    // The stub has no checkpoint.jsx to refuse it; that it was sent is the point.
    assert.deepEqual(writes().map((s) => s.args), [{ checkpointId: 50 }]);
  });
}

await check("revert: the old name coming back before it runs does not let it run unasked", async () => {
  seen.length = 0;
  compName = "Client Final";
  const g = gate();
  slowNth = { op: "list_checkpoints", n: 2, until: g.p };
  const pending = call(plain, "revert_comp", { checkpointId: 50 });
  await sawCalls("list_checkpoints", 2);
  compName = "Hero Title";
  g.open();
  const res = await pending;
  slowNth = null;
  assertRanNothing(res, /never asked/);
});

await check("revert: a damaged checkpoint is left to the tool's own refusal", async () => {
  seen.length = 0;
  damagedCheckpoint = true;
  await call(plain, "revert_comp", { checkpointId: 50 });
  damagedCheckpoint = false;
  assert.deepEqual(ops(), ["list_checkpoints", "revert_comp"]);
});

await check("revert: compId decides which comp is asked about, not the checkpoint's record", async () => {
  // The same comp under a new id: 11 has the recorded name, and 10 no longer does.
  compName = "Client Final";
  otherName = "Hero Title";
  const first = text(await call(plain, "revert_comp", { checkpointId: 50, compId: 11 }));
  const inBatch = text(await call(plain, "run_batch", { ops: [{ op: "revert_comp", args: { checkpointId: 50, compId: 11 } }] }));
  compName = "Hero Title";
  otherName = "Lower Third";
  assert.match(first, /Revert the comp "Hero Title" to checkpoint/);
  assert.match(inBatch, /revert the comp "Hero Title" to checkpoint "before easing", saved 2026-10-30 10:00\./);
});

await check("revert: another comp's compId is not asked about; the tool's own refusal is the answer", async () => {
  reply = { action: "accept", content: {} };
  // Another name, whether or not the recorded comp kept its own; or the recorded name while that comp still has it.
  for (const [recorded, name] of [["Hero Title", "Lower Third"], ["Client Final", "Lower Third"], ["Hero Title", "Hero Title"]]) {
    compName = recorded;
    otherName = name;
    for (const c of [plain, asked]) {
      prompts.length = 0;
      seen.length = 0;
      const res = await call(c, "revert_comp", { checkpointId: 50, compId: 11 });
      assert.equal(prompts.length, 0, name);
      assert.doesNotMatch(text(res), /has not run yet/, name);
      assert.deepEqual(writes().map((s) => s.op), ["revert_comp"]);
    }
  }
  compName = "Hero Title";
  otherName = "Lower Third";
});

await check("twins: a yes to each of two same-named comps runs both, by code and by prompt", async () => {
  otherName = compName;
  trackDeletes = true;
  const codes = {};
  for (const compId of [10, 11]) codes[compId] = codeIn(await call(plain, "delete_comp", { compId }), "delete_comp");
  for (const compId of [10, 11]) {
    const res = await call(plain, "delete_comp", { compId, confirmationCode: codes[compId] });
    assert.equal(res.isError, undefined, `comp ${compId}: ${text(res)}`);
  }
  deleted.clear();
  prompts.length = 0;
  // The twin goes while the prompt for this one is open.
  reply = () => { deleted.add(11); return { action: "accept", content: {} }; };
  const res = await call(asked, "delete_comp", { compId: 10 });
  assert.match(prompts[0].message, /one of 2/);
  assert.equal(res.isError, undefined, text(res));
  deleted.clear();
  trackDeletes = false;
  otherName = "Lower Third";
  reply = { action: "accept", content: {} };
});

await check("twins: renaming the other, or resizing, retiming or adding layers to this one, does not refuse a yes", async () => {
  const change = () => { otherName = "Renamed"; edits = { width: 100, duration: 1, numLayers: 9 }; };
  const undo = () => { otherName = compName; edits = {}; };
  for (const [name, args, answers] of [
    ["delete_comp", { compId: 10 }, {}],
    ["revert_comp", { checkpointId: 50 }, { saveCurrent: false }],
    ["run_batch", { ops: [{ op: "delete_comp", args: { compId: 10 } }, { op: "revert_comp", args: { checkpointId: 50 } }] }, {}],
  ]) {
    undo();
    const first = await call(plain, name, args);
    assert.match(text(first), /one of 2/);
    change();
    const byCode = await call(plain, name, { ...args, ...answers, confirmationCode: codeIn(first, name) });
    assert.equal(byCode.isError, undefined, text(byCode));
    undo();
    reply = () => { change(); return { action: "accept", content: {} }; };
    const byPrompt = await call(asked, name, args);
    assert.equal(byPrompt.isError, undefined, text(byPrompt));
  }
  otherName = "Lower Third";
  edits = {};
  reply = { action: "accept", content: {} };
});

await check("batch: a damaged checkpoint is called that", async () => {
  damagedCheckpoint = true;
  const said = text(await call(plain, "run_batch", { ops: [{ op: "revert_comp", args: { checkpointId: 50 } }] }));
  damagedCheckpoint = false;
  assert.match(said, /checkpoint 50, whose record is damaged, so this step will fail/);
  assert.doesNotMatch(said, /undefined/);
});

await check("another unsaved project replaced by a saved one with its own id is not called a first save", async () => {
  const here = project;
  project = { path: null, docId: "a" };
  const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
  project = { path: "/p/a.aep", docId: "b" };
  seen.length = 0;
  const res = await call(plain, "delete_comp", { compId: 10, confirmationCode: code });
  project = here;
  assertRanNothing(res, /a different project is open/);
  assert.doesNotMatch(text(res), /cannot tell which/);
});

await check("two comps with one name are told apart, and only then", async () => {
  const ask = async (name, args) => text(await call(plain, name, args));
  const calls = (compId) => [
    ["delete_comp", { compId }],
    ...(compId === 10 ? [["revert_comp", { checkpointId: 50, compId }]] : []),
    ["run_batch", { ops: [{ op: "delete_comp", args: { compId } }] }],
  ];
  for (const [name, args] of calls(10)) assert.doesNotMatch(await ask(name, args), /one of 2|id 10|1920x1080/, name);
  otherName = compName;
  for (const [name, args] of calls(10)) assert.match(await ask(name, args), /the comp "Hero Title" \(one of 2 with that name: id 10, 1920x1080, 5 s, 3 layers\)/, name);
  for (const [name, args] of calls(11)) assert.match(await ask(name, args), /the comp "Hero Title" \(one of 2 with that name: id 11, 1080x1920, 12\.5 s, 1 layer\)/, name);
  otherName = "Lower Third";
});

await check("batch: each step says everything it throws away or keeps", async () => {
  const said = text(await call(plain, "run_batch", { ops: [
    { op: "delete_comp", args: { compId: 11, force: true, purgeUnusedSolids: true } },
    { op: "revert_comp", args: { checkpointId: 50, saveCurrent: true } },
  ] }));
  assert.match(said, /delete the comp "Lower Third" and the precomp layers that use it and the solids only it used/);
  assert.match(said, /2026-10-30 10:00, saving its current state first/);
  compName = "Client Final";
  const renamed = text(await call(plain, "run_batch", { ops: [{ op: "revert_comp", args: { checkpointId: 50 } }] }));
  compName = "Hero Title";
  assert.match(renamed, /this step may fail without compId, because the comp was called "Hero Title"/);
});

await check("saving: an ordinary save and a first save keep the code; a first save with no id says why not", async () => {
  const here = project;
  const across = async (before, after) => {
    project = before;
    const code = codeIn(await call(plain, "delete_comp", { compId: 10 }), "delete_comp");
    project = after;
    seen.length = 0;
    const res = await call(plain, "delete_comp", { compId: 10, confirmationCode: code });
    project = here;
    return res;
  };
  for (const [a, b] of [[here, { ...here }], [{ path: null, docId: "d" }, { path: "/p/a.aep", docId: "d" }], [{ path: null, docId: null }, { path: null, docId: null }]]) {
    assert.equal((await across(a, b)).isError, undefined);
  }
  for (const docId of [null, "d"]) {
    const res = await across({ path: null, docId: null }, { path: "/p/a.aep", docId });
    assertRanNothing(res, /had never been saved when the user was asked.*saved for the first time or another project was opened/);
    assert.doesNotMatch(text(res), /a different project is open/);
  }
  assertRanNothing(await across(here, { path: "/p/v2.aep", docId: "new" }), /a different project is open/);
});

await check("a code whose call got no answer does not claim it reached After Effects", async () => {
  const c = new ConfirmationCodes(() => 0);
  const code = c.issue("delete_comp", { compId: 1 }, { message: "?" });
  c.redeem("delete_comp", { compId: 1 }, code, { message: "?" }, 0);
  c.settle(code, true, new errors.BridgeUnreachableError(1)); // as the front desk relays it: no cause
  const why = c.problem("delete_comp", { compId: 1 }, code, 0).why;
  assert.match(why, /not known whether it reached After Effects/);
  assert.doesNotMatch(why, /went to After Effects/);
});

await check("the prompt gives up before a write queued behind it would", async () => {
  process.env.AE_MCP_WRITE_QUEUE_WAIT_MS = "4000";
  const slow = await connect({ elicitation: {} }, () => new Promise(() => {})); // a person who never answers
  delete process.env.AE_MCP_WRITE_QUEUE_WAIT_MS;
  seen.length = 0;
  const pending = slow.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
  while (!seen.some((s) => s.op === "get_comp")) await new Promise((r) => setTimeout(r, 5));
  const later = slow.client.callTool({ name: "set_comp", arguments: { compId: 11, name: "x" } });
  const res = await pending;
  assert.equal(res.isError, true);
  assert.match(text(res), /nobody answered the confirmation prompt within 4 seconds/);
  const other = await later;
  assert.equal(other.isError, undefined, `the queued write timed out first: ${text(other)}`);
  assert.deepEqual(writes().map((s) => s.op), ["set_comp"]);
  await slow.client.close();
});

await check("a write queued earlier than the confirmation does not time out while the prompt is open", async () => {
  process.env.AE_MCP_WRITE_QUEUE_WAIT_MS = "4000";
  const slow = await connect({ elicitation: {} }, () => new Promise(() => {}));
  delete process.env.AE_MCP_WRITE_QUEUE_WAIT_MS;
  seen.length = 0;
  // W0 holds the queue for 1s; the confirmation and S queue behind it at once,
  // so S's queue clock starts a second before the prompt does.
  const w0 = slow.client.callTool({ name: "set_comp", arguments: { compId: 99, name: "w0" } });
  await new Promise((r) => setTimeout(r, 20));
  const d = slow.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
  await new Promise((r) => setTimeout(r, 20));
  const sCall = slow.client.callTool({ name: "set_comp", arguments: { compId: 11, name: "s" } });
  const [w0r, dr, sr] = await Promise.all([w0, d, sCall]);
  assert.equal(w0r.isError, undefined, text(w0r));
  assert.equal(dr.isError, true);
  assert.match(text(dr), /nobody answered/);
  assert.equal(sr.isError, undefined, `the write queued behind the prompt timed out: ${text(sr)}`);
  assert.match(text(sr), /waited for the user to answer a confirmation/);
  await slow.client.close();
});

await check("front desk: a pending prompt in one session does not hold another session's writes", async () => {
  const deskPort = await new Promise((r) => {
    const t = net.createServer().listen(0, "127.0.0.1", () => { const p = t.address().port; t.close(() => r(p)); });
  });
  let release;
  const held = new Promise((r) => (release = r));
  const a = await connect({ elicitation: {} }, async () => { await held; return { action: "accept", content: {} }; }, { frontDesk: { port: deskPort } });
  const b = await connect({}, null, { frontDesk: { port: deskPort } });
  // Let both elect: one leads the desk, the other joins it.
  await b.client.callTool({ name: "list_comps", arguments: {} });
  await a.client.callTool({ name: "list_comps", arguments: {} });
  seen.length = 0;
  const pending = a.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
  while (!seen.some((s) => s.op === "get_comp")) await new Promise((r) => setTimeout(r, 5));
  const other = await Promise.race([
    b.client.callTool({ name: "set_comp", arguments: { compId: 11, name: "b" } }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("session B's write waited behind session A's prompt")), 3000)),
  ]);
  assert.equal(other.isError, undefined, text(other));
  release();
  const res = await pending;
  assert.equal(res.isError, undefined, text(res));
  assert.deepEqual(writes().map((s) => s.op), ["set_comp", "delete_comp"]);
  await a.client.close();
  await b.client.close();
});

await check("a throw from the confirmation never leaks the reservation or the pause", async () => {
  const broken = await connect({ elicitation: {} }, () => ({ action: "accept", content: {} }), {
    confirmWithUser: async () => { throw new Error("boom"); },
  });
  seen.length = 0;
  const res = await broken.client.callTool({ name: "delete_comp", arguments: { compId: 10 } });
  assert.equal(res.isError, true, text(res));
  assert.match(text(res), /delete_comp was not run/);
  assert.match(text(res), /boom/);
  const next = await Promise.race([
    broken.client.callTool({ name: "set_comp", arguments: { compId: 11, name: "after" } }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("the next write waited on a leaked reservation")), 2000)),
  ]);
  assert.equal(next.isError, undefined, text(next));
  assert.deepEqual(writes().map((s) => s.op), ["set_comp"]);
  await broken.client.close();
});

await check("the call cancelled while the prompt is open runs nothing", async () => {
  seen.length = 0;
  let release;
  hold = new Promise((r) => (release = r));
  const ac = new AbortController();
  const pending = asked.client.callTool({ name: "delete_comp", arguments: { compId: 10 } }, undefined, { signal: ac.signal });
  while (!seen.some((s) => s.op === "get_comp")) await new Promise((r) => setTimeout(r, 5));
  await new Promise((r) => setTimeout(r, 20));
  ac.abort();
  await pending.then(() => {}, () => {});
  release();
  hold = null;
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(!ops().includes("delete_comp"), `delete_comp reached the bridge after a cancel: ${ops()}`);
});

// ---------------------------------------------------------------------------
// confirmWithUser on its own: the failure modes a stub client cannot easily produce.
// ---------------------------------------------------------------------------

await check("no answer in time is a refusal, never a yes", async () => {
  const waitForAbort = (_p, sig) => new Promise((_, rej) => sig.addEventListener("abort", () => rej(new Error("aborted"))));
  const out = await confirmWithUser("delete_comp", { compId: 1 }, prompt, waitForAbort, undefined, undefined, 50);
  assert.equal(out.proceed, false);
  assert.match(out.message, /nobody answered the confirmation prompt within 1 second/);
  assert.match(out.message, /Nothing in the After Effects project was changed/);
});

await check("a client answering -32001 is a failed prompt, not 'nobody answered'", async () => {
  const out = await confirmWithUser("delete_comp", { compId: 1 }, prompt, async () => {
    throw new McpError(ErrorCode.RequestTimeout, "Request timed out");
  });
  assert.equal(out.proceed, false);
  assert.match(out.message, /confirmation prompt failed/);
  assert.doesNotMatch(out.message, /nobody answered/);
});

await check("the queue clock behind a confirmation stops, and the timeout says what it waited for", async () => {
  const q = new WriteQueue({ maxWaitMs: 300, maxDepth: 8 });
  const a = await q.acquire("delete_comp");
  const resume = a.pauseWaiters();
  let settled = null;
  const b = q.acquire("set_comp").then(() => (settled = "granted"), (e) => (settled = e));
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(settled, null, "a waiter timed out while the holder waited on a person");
  resume();
  await b;
  assert.ok(settled instanceof Error, "the waiter should time out once the clock runs again");
  assert.match(settled.message, /waited for the user to answer a confirmation prompt/);
  a.release();
});

await check("a stale resume ends only its own pause", async () => {
  const q = new WriteQueue({ maxWaitMs: 300, maxDepth: 8 });
  const a = await q.acquire("delete_comp");
  const resumeA = a.pauseWaiters();
  const bP = q.acquire("revert_comp");
  a.release(); // A's pause ends with it; B takes the queue
  const b = await bP;
  b.pauseWaiters();
  let settled = null;
  const c = q.acquire("set_comp").then(() => (settled = "granted"), (e) => (settled = e));
  resumeA(); // stale: must not restart C's clock under B's pause
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(settled, null, "A's stale resume ended B's pause");
  b.release();
  await c;
});

await check("a full queue behind a pending confirmation says so", async () => {
  const q = new WriteQueue({ maxWaitMs: 10_000, maxDepth: 1 });
  const a = await q.acquire("delete_comp");
  a.pauseWaiters();
  const first = q.acquire("set_comp");
  await assert.rejects(q.acquire("set_layer"), /waits for the user to answer a confirmation prompt/);
  a.release();
  (await first).release();
});

await check("any other prompt failure refuses", async () => {
  for (const err of [
    Object.assign(new Error("Elicitation response content does not match requested schema"), { code: -32602 }),
    Object.assign(new Error("User dismissed"), { code: -1 }),
    new Error("transport closed"),
  ]) {
    const out = await confirmWithUser("delete_comp", { compId: 1 }, prompt, async () => { throw err; });
    assert.equal(out.proceed, false, err.message);
    assert.match(out.message, /was not run/);
  }
  assert.equal(cannotElicit(new Error("Client does not support form elicitation.")), true);
});

await check("cannotElicit trusts the wire's code, never its text", async () => {
  assert.equal(cannotElicit(new McpError(ErrorCode.InternalError, "Client does not support form elicitation.")), false);
  assert.equal(cannotElicit(new McpError(ErrorCode.MethodNotFound, "x")), true);
  assert.equal(cannotElicit(new Error("Client does not support form elicitation.")), true);
});

await check("a cancelled call is a refusal even when the error would otherwise fall back", async () => {
  const ac = new AbortController();
  ac.abort();
  const out = await confirmWithUser("delete_comp", { compId: 1 }, prompt, async () => {
    throw new McpError(ErrorCode.MethodNotFound, "x");
  }, ac.signal);
  assert.equal(out.proceed, false);
  assert.match(out.message, /cancelled while the confirmation prompt was open/);
});

await check("the prompt limit sits under the queue wait, counted from the reservation", async () => {
  assert.equal(confirmTimeoutMs(0, 600_000), 300_000);
  assert.equal(confirmTimeoutMs(10_000, 60_000), 44_000);
  assert.ok(confirmTimeoutMs(0, 4000) < 4000);
});

await check("a client that advertised elicitation but cannot show it is reported as such, never as a yes", async () => {
  const logged = [];
  const out = await confirmWithUser(
    "delete_comp", { compId: 1 }, prompt,
    async () => { throw new McpError(ErrorCode.MethodNotFound, "Method not found"); },
    undefined, (m) => logged.push(m)
  );
  assert.deepEqual(out, { proceed: false, cannotAsk: true });
  assert.equal(logged.length, 1, "the fallback is logged");
});

await check("the refusal sentence names the tool and forbids a silent retry", async () => {
  const m = notRunMessage("revert_comp", "the user declined it");
  assert.match(m, /^revert_comp was not run/);
  assert.match(m, /Do not call it again unless the user asks/);
});

await plain.client.close();
await asked.client.close();
wss.close();
bridge.close();
console.log(`elicitation: ${passed} checks passed`);
// Settle before exiting: `process.exit()` straight after a `fetch` crashes
// Node 24 on Windows (nodejs/node#56645; docs/fragile-areas-server.md).
await new Promise((r) => setTimeout(r, 200));
process.exit(0);
