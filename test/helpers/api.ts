// Runs the real API / worker as child processes (step 8.1) and talks to the
// API like the frontend does (Bearer token, encrypted response bodies).
import { ChildProcess, spawn } from "child_process";
import { createDecipheriv } from "crypto";
import jwt from "jsonwebtoken";
import path from "path";
import { TEST_ENV, testEnv } from "./env";

const ROOT = path.resolve(__dirname, "../..");

export interface Proc {
  child: ChildProcess;
  output: () => string;
  exited: Promise<number | null>;
}

/** Starts `src/<entry>` with ts-node (transpile only) and the test env. */
export function start(entry: string, env: Record<string, string> = {}, preload: string[] = []): Proc {
  let out = "";
  const child = spawn(
    process.execPath,
    ["-r", "ts-node/register/transpile-only", ...preload.flatMap((p) => ["-r", p]), path.join(ROOT, "src", entry)],
    { cwd: ROOT, env: testEnv({ TS_NODE_PROJECT: path.join(ROOT, "tsconfig.json"), ...env }), stdio: ["ignore", "pipe", "pipe"] },
  );
  child.stdout!.on("data", (d) => (out += d));
  child.stderr!.on("data", (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on("exit", (code) => r(code)));
  return { child, output: () => out, exited };
}

export async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, timeoutMs = 60_000, everyMs = 250): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last: any;
  while (Date.now() < until) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (e) {
      last = e;
    }
    await new Promise((r) => setTimeout(r, everyMs));
  }
  throw new Error(`Timed out waiting for ${what}${last ? `: ${last?.message ?? last}` : ""}`);
}

export async function stop(p: Proc | undefined, signal: NodeJS.Signals = "SIGTERM") {
  if (!p || p.child.exitCode !== null || p.child.signalCode) return;
  p.child.kill(signal);
  await Promise.race([p.exited, new Promise((r) => setTimeout(r, 15_000))]);
}

export function accessToken(userId: string, studentId: string) {
  return jwt.sign({ id: userId, sid: studentId, type: "Student" }, TEST_ENV.JWT_SECRET_ACCESS_TOKEN, { algorithm: "HS256", expiresIn: "15m" });
}

export function decrypt(payload: string): any {
  if (!payload) return payload;
  const [iv, data] = payload.split(":");
  const d = createDecipheriv("aes-256-cbc", Buffer.from(TEST_ENV.ENCRYPTION_KEY), Buffer.from(iv, "hex"));
  return JSON.parse(Buffer.concat([d.update(Buffer.from(data, "hex")), d.final()]).toString());
}

export function client(base: string, token: string) {
  const call = async (method: string, url: string, body?: any) => {
    const res = await fetch(base + url, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", origin: "http://localhost:3000" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json: any = await res.json().catch(() => null);
    const data = typeof json?.data === "string" && json.data.includes(":") ? decrypt(json.data) : json?.data;
    return { status: res.status, message: json?.message, data };
  };
  return { get: (u: string) => call("GET", u), post: (u: string, b: any) => call("POST", u, b) };
}
