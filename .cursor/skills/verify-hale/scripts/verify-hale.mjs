#!/usr/bin/env node
// verify-hale: drive Hale Prod the way a parent does, through the Prod probe door.
//
//   verify-hale.mjs doctor [--from +1437555XXXX]
//   verify-hale.mjs send --from +1437555XXXX --text "<parent text>" [--text "<second text>" ...] [--feature <id>] [--wait 120] [--gap 0]
//   verify-hale.mjs captured --from +1437555XXXX [--since <ISO>]
//   verify-hale.mjs cleanup
//
// The door (POST /api/channels/probe/inbound) stores the same Linq inbound event a
// parent's SMS stores; the turn runs on the Prod inbound drain. Replies to a
// fictional +1 437-555 number are captured in prod_probe_captured_sends and never
// handed to Linq, so no phone receives anything.
//
// Secret: PROD_PROBE_SECRET from the environment, else from the file named by
// PROD_PROBE_SECRET_FILE (default /workspace/secrets/prod-probe-secret.env).
// The secret is never printed.
//
// Evidence goes to $VERIFY_HALE_EVIDENCE (default /workspace/verify-hale-evidence).
// Scratch files go to $VERIFY_HALE_SCRATCH (default /workspace/verify-hale-scratch).
// Never /tmp.

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const BASE = process.env.VERIFY_HALE_BASE_URL ?? 'https://app.villagehale.com';
const EVIDENCE = process.env.VERIFY_HALE_EVIDENCE ?? '/workspace/verify-hale-evidence';
const SCRATCH = process.env.VERIFY_HALE_SCRATCH ?? '/workspace/verify-hale-scratch';
const SECRET_FILE = process.env.PROD_PROBE_SECRET_FILE ?? '/workspace/secrets/prod-probe-secret.env';
const CANARY = '+14375550100';
const DUMMY_DEFAULT = '+14375550191';
const FICTIONAL = /^\+1437555\d{4}$/;
const LEDGER = join(EVIDENCE, 'turns-ledger.jsonl');

function die(msg, code = 2) {
  console.error(`verify-hale: ${msg}`);
  process.exit(code);
}

function readSecret() {
  const fromEnv = (process.env.PROD_PROBE_SECRET ?? '').trim();
  if (fromEnv) return fromEnv;
  if (!existsSync(SECRET_FILE)) die(`no PROD_PROBE_SECRET in env and no secret file at ${SECRET_FILE}`);
  const line = readFileSync(SECRET_FILE, 'utf8').split('\n').find((l) => l.startsWith('PROD_PROBE_SECRET='));
  if (!line) die(`${SECRET_FILE} has no PROD_PROBE_SECRET= line`);
  return line.slice('PROD_PROBE_SECRET='.length).trim().replace(/^["']|["']$/g, '');
}

const SECRET = readSecret();
const redact = (s) => String(s).split(SECRET).join('<redacted>');

function hst(d = new Date()) {
  return `${new Date(d.getTime() - 10 * 3600 * 1000).toISOString().replace('T', ' ').replace('Z', '')} HST`;
}

async function req(path, init = {}) {
  const res = await fetch(BASE + path, {
    ...init,
    headers: { PROD_PROBE_SECRET: SECRET, 'content-type': 'application/json', ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(60_000),
  });
  const text = redact(await res.text());
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, text, json };
}

function bubbleText(body) {
  if (typeof body === 'string') return body;
  const m = body && typeof body.message === 'object' ? body.message : body;
  const parts = m && Array.isArray(m.parts) ? m.parts : null;
  if (!parts) return JSON.stringify(body);
  return parts.map((p) => (p.type && p.type !== 'text' ? `[${p.type}] ` : '') + (p.value ?? p.url ?? '')).join(' / ');
}

async function captured(from) {
  const r = await req(`/api/channels/probe/captured?to=${encodeURIComponent(from)}`);
  if (r.status !== 200) return { status: r.status, sends: null, raw: r.text.slice(0, 200) };
  return { status: 200, sends: Array.isArray(r.json?.sends) ? r.json.sends : [] };
}

function parseArgs(argv) {
  const out = { _: [], text: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = argv[i + 1] !== undefined && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
      if (key === 'text') out.text.push(val);
      else out[key] = val;
    } else out._.push(a);
  }
  return out;
}

function checkFrom(from) {
  if (!FICTIONAL.test(from ?? '')) die(`--from must be a fictional +1437555XXXX number (got ${from ?? 'nothing'}). Never a real parent's number.`);
  return from;
}

function ensureDirs() {
  mkdirSync(EVIDENCE, { recursive: true });
  mkdirSync(SCRATCH, { recursive: true });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function doctor(args) {
  ensureDirs();
  const from = checkFrom(args.from ?? DUMMY_DEFAULT);
  const lines = [];
  const say = (s) => { lines.push(s); console.log(s); };
  say(`doctor at ${hst()} against ${BASE}`);
  let health = 0;
  try {
    const res = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(30_000) });
    health = res.status;
  } catch (e) { say(`health: request failed ${redact(e.message)}`); }
  say(`health: HTTP ${health}`);
  const cap = await captured(from);
  say(`probe door for ${from}: HTTP ${cap.status}${cap.status === 200 ? `, ${cap.sends.length} captured sends on record` : `, ${cap.raw}`}`);
  if (cap.status === 404) say('probe door is dark (PROD_PROBE_DOOR_ENABLED is not true) — do not drive');
  if (cap.status === 401) say('probe secret rejected — do not drive');
  if (from === CANARY) {
    say('note: +14375550100 is the hourly inbound canary household (6af24974). The door refuses it with 400 family_not_probe unless it is listed in PROD_PROBE_FAMILIES. On Dec 28 2026 it was not listed.');
  }
  const ok = health >= 200 && health < 500 && cap.status === 200;
  say(ok ? 'doctor: OK' : 'doctor: NOT OK');
  writeFileSync(join(EVIDENCE, 'doctor.txt'), `${lines.join('\n')}\n`);
  process.exit(ok ? 0 : 1);
}

async function send(args) {
  ensureDirs();
  const from = checkFrom(args.from);
  if (args.text.length === 0) die('send needs at least one --text');
  const feature = args.feature ?? 'unlabeled';
  const waitMs = Number(args.wait ?? 120) * 1000;
  const gapMs = Number(args.gap ?? 0) * 1000;
  const runId = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = join(EVIDENCE, `${feature}-${runId}`);
  mkdirSync(dir, { recursive: true });
  const log = [];
  const L = (s) => { const l = `${new Date().toISOString()} (${hst()}) ${s}`; log.push(l); console.log(l); };

  const before = await captured(from);
  if (before.status !== 200) die(`captured read failed before send: HTTP ${before.status} ${before.raw}`, 1);
  const seen = new Set(before.sends.map((s) => s.providerMessageId ?? s.capturedAt));
  const t0 = new Date();
  L(`START feature=${feature} from=${from} captured_before=${before.sends.length}`);

  const inbound = [];
  for (const text of args.text) {
    const sentAt = new Date();
    const r = await req('/api/channels/probe/inbound', { method: 'POST', body: JSON.stringify({ from, text }) });
    L(`IN  ${from} ${JSON.stringify(text)} [${r.status} ${r.text.slice(0, 200)}]`);
    inbound.push({ text, sentAt: sentAt.toISOString(), status: r.status, response: r.json ?? r.text.slice(0, 200) });
    appendFileSync(LEDGER, `${JSON.stringify({ at: sentAt.toISOString(), hst: hst(sentAt), from, feature, status: r.status })}\n`);
    if (r.status !== 200) {
      L(`STOP inbound refused with HTTP ${r.status}; not retrying`);
      break;
    }
    if (gapMs > 0) await sleep(gapMs);
  }

  let fresh = [];
  if (inbound.some((i) => i.status === 200)) {
    let lastNew = null;
    let count = 0;
    while (Date.now() - t0.getTime() < waitMs) {
      await sleep(2500);
      const c = await captured(from);
      if (c.status !== 200) continue;
      fresh = c.sends.filter((s) => !seen.has(s.providerMessageId ?? s.capturedAt));
      if (fresh.length > count) { count = fresh.length; lastNew = Date.now(); }
      // Replies settle: stop 15 s after the newest new bubble.
      if (lastNew && Date.now() - lastNew >= 15_000) break;
    }
  }
  for (const s of fresh) L(`OUT ${s.capturedAt} (${hst(new Date(s.capturedAt))}) ${bubbleText(s.body).replace(/\n/g, ' / ')}`);
  if (fresh.length === 0) L('OUT (none captured)');
  const accepted = inbound.length > 0 && inbound.every((i) => i.status === 200);
  const verdict = accepted && fresh.length > 0 ? 'REPLIED' : accepted ? 'NO_REPLY' : 'REFUSED';
  L(`END verdict=${verdict} bubbles=${fresh.length}`);

  writeFileSync(join(dir, 'drive.log'), `${log.join('\n')}\n`);
  writeFileSync(join(dir, 'drive.json'), `${JSON.stringify({ feature, from, startedAt: t0.toISOString(), inbound, replies: fresh, verdict }, null, 2)}\n`);
  console.log(`evidence: ${dir}`);
  process.exit(verdict === 'REPLIED' ? 0 : 1);
}

async function capturedCmd(args) {
  const from = checkFrom(args.from);
  const c = await captured(from);
  if (c.status !== 200) die(`HTTP ${c.status} ${c.raw}`, 1);
  const since = args.since ? new Date(args.since).getTime() : 0;
  for (const s of c.sends) {
    if (new Date(s.capturedAt).getTime() < since) continue;
    console.log(`${s.capturedAt} (${hst(new Date(s.capturedAt))}) ${bubbleText(s.body).replace(/\n/g, ' / ')}`);
  }
}

function cleanup() {
  // Removes scratch only. Evidence under VERIFY_HALE_EVIDENCE is never touched.
  if (existsSync(SCRATCH)) {
    for (const f of readdirSync(SCRATCH)) rmSync(join(SCRATCH, f), { recursive: true, force: true });
    rmSync(SCRATCH, { recursive: true, force: true });
  }
  console.log(`cleanup: scratch ${SCRATCH} removed; evidence kept at ${EVIDENCE}`);
}

const [cmd, ...rest] = process.argv.slice(2);
const args = parseArgs(rest);
if (cmd === 'doctor') await doctor(args);
else if (cmd === 'send') await send(args);
else if (cmd === 'captured') await capturedCmd(args);
else if (cmd === 'cleanup') cleanup();
else die('usage: verify-hale.mjs doctor|send|captured|cleanup [...]');
