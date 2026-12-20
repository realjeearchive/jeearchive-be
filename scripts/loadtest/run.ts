// Load test (plan step 8.2): N students take a test at the same time, the
// way the frontend does it. Run against a LOCAL or STAGING API, never
// production. Needs the accounts from `npm run loadtest:seed`.
//
//   BASE_URL=http://127.0.0.1:10000 LOADTEST_PAPER_ID=... LOADTEST_PASSWORD=... \
//   ENCRYPTION_KEY=... npm run loadtest
//
// Per student: log in → start the paper → open it → every SAVE_EVERY_SEC
// change CHANGES_PER_SAVE answers and autosave (changed + active question,
// like the frontend) → after DURATION_MIN open the paper again and compare
// every acknowledged answer → submit → wait for the report from the DB.
//
// Pass: p95 of /update < P95_LIMIT_MS (500), 0 lost answers, 0 × 429,
// 0 × 5xx, every submit's report matches the answers sent.
import { createDecipheriv } from "crypto";

const env = (k: string, d?: string) => process.env[k] ?? d ?? "";
const BASE = env("BASE_URL", "http://127.0.0.1:10000").replace(/\/$/, "");
const STUDENTS = Number(env("STUDENTS", "300"));
const DURATION_MS = Number(env("DURATION_MIN", "20")) * 60_000;
const SAVE_EVERY_MS = Number(env("SAVE_EVERY_SEC", "120")) * 1000;
const CHANGES = Number(env("CHANGES_PER_SAVE", "3"));
const RAMP_MS = Number(env("RAMP_SEC", "60")) * 1000;
const P95_LIMIT = Number(env("P95_LIMIT_MS", "500"));
const REPORT_WAIT_MS = Number(env("REPORT_WAIT_SEC", "180")) * 1000;
const PAPER_ID = env("LOADTEST_PAPER_ID", "loadtest-paper");
const PASSWORD = env("LOADTEST_PASSWORD");
const KEY = env("ENCRYPTION_KEY");
const FIRST = Number(env("FIRST_STUDENT", "1"));

if (/jeearchive-be-production|api\.jeearchive\.com/.test(BASE) && env("LOADTEST_I_AM_SURE") !== "production") {
  console.error(`Refusing to load-test ${BASE}: that looks like production. Use staging.`);
  process.exit(2);
}
if (!PASSWORD || Buffer.byteLength(KEY) !== 32) {
  console.error("Set LOADTEST_PASSWORD (from the seed) and ENCRYPTION_KEY (the API's, 32 bytes).");
  process.exit(2);
}

// ── measurements ─────────────────────────────────────────────────
const lat: Record<string, number[]> = {};
const codes: Record<string, Record<number, number>> = {};
const problems: string[] = [];
let lost = 0, checkedAnswers = 0, reportMismatch = 0, reportsReady = 0, submitted = 0;
const note = (msg: string) => { if (problems.length < 30) problems.push(msg); };

function decrypt(p: any) {
  if (typeof p !== "string" || !p.includes(":")) return p;
  const [iv, data] = p.split(":");
  const d = createDecipheriv("aes-256-cbc", Buffer.from(KEY), Buffer.from(iv, "hex"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(data, "hex")), d.final()]).toString());
}

async function call(name: string, method: string, path: string, token?: string, body?: any) {
  const t0 = performance.now();
  let status = 0, json: any = null;
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    status = res.status;
    json = await res.json().catch(() => null);
  } catch (e: any) {
    status = 599; // network error / timeout
    note(`${name}: ${e?.name ?? e}`);
  }
  (lat[name] ??= []).push(performance.now() - t0);
  ((codes[name] ??= {})[status] = (codes[name][status] ?? 0) + 1);
  return { status, message: json?.message, data: decrypt(json?.data) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pick = <T,>(a: T[]) => a[Math.floor(Math.random() * a.length)];

type Q = { id: string; type: string };
function questionsOf(session: any): { qs: Q[]; server: Map<string, string[]> } {
  const qs: Q[] = [];
  const server = new Map<string, string[]>();
  const walk = (x: any) => {
    if (Array.isArray(x)) return x.forEach(walk);
    if (x && typeof x === "object") {
      if (typeof x.id === "string" && x.attemptStatus) {
        qs.push({ id: x.id, type: x.type });
        server.set(x.id, Array.isArray(x.attemptStatus.userAnswer) ? x.attemptStatus.userAnswer.map(String) : []);
        return;
      }
      for (const k of Object.keys(x)) if (k !== "paperDetails" && k !== "session") walk(x[k]);
    }
  };
  walk(session);
  return { qs, server };
}

function randomAnswer(type: string): string[] {
  if (/Integer/.test(type)) return [String(Math.floor(Math.random() * 20))];
  if (/Multi/.test(type)) return ["A", "B", "C", "D"].filter(() => Math.random() < 0.5).concat("A").filter((v, i, a) => a.indexOf(v) === i);
  return [pick(["A", "B", "C", "D"])];
}

async function student(n: number, startAt: number, endAt: number) {
  await sleep(Math.max(0, startAt - Date.now()));
  const login = await call("login", "POST", "/api/auth/login", undefined, { email: `loadtest-${n}@loadtest.invalid`, password: PASSWORD, remberMe: false });
  const token = login.data?.accessToken;
  if (login.status !== 200 || !token) return note(`student ${n}: login ${login.status}`);

  const created = await call("create", "POST", "/api/testStatus/create", token, { paperId: PAPER_ID });
  const testId = created.data?.testId;
  if (created.status !== 200 || !testId) return note(`student ${n}: create ${created.status}`);

  const opened = await call("getPaper", "GET", `/api/testStatus/getPaper?testStatusId=${testId}`, token);
  const { qs } = questionsOf(opened.data);
  if (opened.status !== 200 || !qs.length) return note(`student ${n}: getPaper ${opened.status}, ${qs.length} questions`);

  const answers = new Map<string, string[]>(); // what the student entered
  const acked = new Map<string, string[]>();   // what the server confirmed
  const timeSpent = new Map<string, number>();
  let changed = new Set<string>();
  let active = qs[0].id;
  const t0 = Date.now();
  const timeLeft = () => Math.max(0, 10_800 - Math.round((Date.now() - t0) / 1000));
  const payloadFor = (ids: Iterable<string>) => {
    const out: Record<string, any> = {};
    for (const id of ids) out[id] = { questionId: id, userAnswer: answers.get(id) ?? [], isVisited: true, markedForReview: false, timeSpent: timeSpent.get(id) ?? 0 };
    return out;
  };

  // Autosaves, starting at a random point of the first interval.
  let next = Date.now() + Math.random() * SAVE_EVERY_MS;
  while (next < endAt) {
    await sleep(next - Date.now());
    next += SAVE_EVERY_MS;
    for (let c = 0; c < CHANGES; c++) {
      const q = pick(qs);
      answers.set(q.id, randomAnswer(q.type));
      timeSpent.set(q.id, (timeSpent.get(q.id) ?? 0) + Math.round(SAVE_EVERY_MS / 1000 / CHANGES));
      changed.add(q.id);
      active = q.id;
    }
    const sending = new Set([...changed, active]);
    const snapshot = new Map([...sending].map((id) => [id, answers.get(id) ?? []]));
    const r = await call("update", "POST", "/api/testStatus/update", token, {
      testId, paperId: PAPER_ID, timeLeft: timeLeft(), state: "IN_PROGRESS",
      activeSection: "Physics", activeQuestionId: active, timeStamp: new Date().toISOString(), questionsById: payloadFor(sending),
    });
    if (r.status === 200) {
      for (const [id, a] of snapshot) acked.set(id, a);
      changed = new Set([...changed].filter((id) => answers.get(id) !== snapshot.get(id)));
    }
  }

  // Reload: every acknowledged answer must be there.
  await sleep(Number(env("RELOAD_DELAY_MS", "2000")));
  const reload = await call("getPaper", "GET", `/api/testStatus/getPaper?testStatusId=${testId}`, token);
  if (reload.status === 200) {
    const { server } = questionsOf(reload.data);
    for (const [id, a] of acked) {
      checkedAnswers++;
      if (JSON.stringify(server.get(id) ?? []) !== JSON.stringify(a)) {
        lost++;
        note(`student ${n}: ${id} server ${JSON.stringify(server.get(id))} vs sent ${JSON.stringify(a)}`);
      }
    }
  } else note(`student ${n}: reload ${reload.status}`);

  // Submit everything, like the frontend.
  const sub = await call("submit", "POST", "/api/testStatus/submitTest", token, {
    testId, timeLeft: timeLeft(), questionsById: payloadFor(qs.map((q) => q.id)),
  });
  if (sub.status !== 200) return note(`student ${n}: submit ${sub.status}`);
  submitted++;
  const attempted = [...answers.values()].filter((a) => a.length).length;
  if (sub.data?.overall?.totalAttempted !== attempted) {
    reportMismatch++;
    note(`student ${n}: report says ${sub.data?.overall?.totalAttempted} attempted, sent ${attempted}`);
  }

  // The worker builds the stored report.
  const until = Date.now() + REPORT_WAIT_MS;
  while (Date.now() < until) {
    await sleep(5000 + Math.random() * 1000);
    const rep = await call("report", "GET", `/api/analytics/test?testId=${testId}`, token);
    if (rep.status === 200 && rep.message !== "Test data from cache") {
      reportsReady++;
      if (Number(rep.data?.overall?.totalAttempted) !== attempted) {
        reportMismatch++;
        note(`student ${n}: stored report ${rep.data?.overall?.totalAttempted} attempted, sent ${attempted}`);
      }
      return;
    }
  }
  note(`student ${n}: stored report not ready after ${REPORT_WAIT_MS / 1000}s`);
}

const pct = (a: number[], p: number) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)]);
};

async function main() {
  const started = new Date();
  console.log(`Load test: ${STUDENTS} students on ${BASE}, ${DURATION_MS / 60_000} min, autosave every ${SAVE_EVERY_MS / 1000}s (${CHANGES} changes), ramp ${RAMP_MS / 1000}s`);
  const t0 = Date.now();
  await Promise.all(
    Array.from({ length: STUDENTS }, (_, i) => {
      const startAt = t0 + (RAMP_MS * i) / STUDENTS;
      return student(FIRST + i, startAt, startAt + DURATION_MS).catch((e) => note(`student ${FIRST + i}: ${e?.message ?? e}`));
    }),
  );
  const ended = new Date();

  const rows = Object.keys(lat).map((k) => ({
    endpoint: k, requests: lat[k].length, p50: pct(lat[k], 50), p95: pct(lat[k], 95), p99: pct(lat[k], 99), max: pct(lat[k], 100),
    statuses: Object.entries(codes[k]).map(([c, n]) => `${c}×${n}`).join(" "),
  }));
  console.table(rows);
  const all = Object.values(codes).flatMap((c) => Object.entries(c));
  const n429 = all.filter(([c]) => c === "429").reduce((s, [, n]) => s + n, 0);
  const n5xx = all.filter(([c]) => Number(c) >= 500).reduce((s, [, n]) => s + n, 0);
  const updateP95 = pct(lat.update ?? [], 95);
  const checks = {
    [`update p95 < ${P95_LIMIT} ms (${updateP95})`]: updateP95 < P95_LIMIT,
    [`lost answers = 0 (${lost} of ${checkedAnswers} checked)`]: lost === 0 && checkedAnswers > 0,
    [`429 responses = 0 (${n429})`]: n429 === 0,
    [`5xx / network errors = 0 (${n5xx})`]: n5xx === 0,
    [`all ${STUDENTS} submitted (${submitted})`]: submitted === STUDENTS,
    [`stored reports ready (${reportsReady}/${submitted})`]: reportsReady === submitted,
    [`reports match the answers (${reportMismatch} mismatches)`]: reportMismatch === 0,
  };
  for (const [k, ok] of Object.entries(checks)) console.log(`${ok ? "PASS" : "FAIL"}  ${k}`);
  if (problems.length) console.log("\nFirst problems:\n  " + problems.join("\n  "));
  console.log(`\nWindow for the TiDB RU / Railway graphs: ${started.toISOString()} → ${ended.toISOString()}`);
  process.exit(Object.values(checks).every(Boolean) ? 0 : 1);
}

main();
