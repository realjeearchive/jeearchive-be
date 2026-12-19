import { createHash } from "crypto";

/**
 * A Lua script run with EVALSHA (only the 40-char hash is sent), falling back
 * to EVAL once if the server doesn't have it cached yet (NOSCRIPT).
 */
export class RedisScript {
  readonly sha: string;

  constructor(readonly source: string) {
    this.sha = createHash("sha1").update(source).digest("hex");
  }

  async run(client: any, keys: string[], args: (string | number)[]): Promise<any> {
    const options = { keys, arguments: args.map(String) };
    try {
      return await client.evalSha(this.sha, options);
    } catch (err: any) {
      if (!String(err?.message ?? "").includes("NOSCRIPT")) throw err;
      return client.eval(this.source, options);
    }
  }
}
