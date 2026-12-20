// A local stand-in for Sentry's ingest endpoint (step 8.3): collects the
// envelopes the real SDK sends, so tests can check what would be reported.
import http from "http";
import { AddressInfo } from "net";
import { gunzipSync } from "zlib";

export interface FakeSentry {
  dsn: string;
  events: any[];
  close: () => Promise<void>;
}

export async function fakeSentry(): Promise<FakeSentry> {
  const events: any[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = Buffer.concat(chunks);
      if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
      const lines = body.toString().split("\n").filter(Boolean);
      for (let i = 1; i < lines.length - 1; i += 2) {
        try {
          const head = JSON.parse(lines[i]);
          if (head.type === "event") events.push(JSON.parse(lines[i + 1]));
        } catch {}
      }
      res.writeHead(200, { "content-type": "application/json" }).end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { dsn: `http://publickey@127.0.0.1:${port}/1`, events, close: () => new Promise((r) => server.close(() => r())) };
}
