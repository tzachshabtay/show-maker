import { access } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { LocalMediaServer, parseSingleByteRange } from "./localMediaServer";

const servers: LocalMediaServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

function request(
  port: number,
  pathname: string,
  options: { method?: string; range?: string; probe?: boolean } = {},
) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
    const request = httpRequest({
      hostname: "127.0.0.1",
      port,
      path: pathname,
      method: options.method ?? "GET",
      headers: {
        ...(options.range ? { Range: options.range } : {}),
        ...(options.probe ? { "X-Show-Maker-Probe": "1" } : {}),
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => resolve({
        status: response.statusCode ?? 0,
        headers: response.headers,
        body: Buffer.concat(chunks),
      }));
    });
    request.once("error", reject);
    request.end();
  });
}

function openPausedRequest(port: number, pathname: string) {
  return new Promise<{ request: ReturnType<typeof httpRequest>; response: IncomingMessage }>(
    (resolve, reject) => {
      const pending = httpRequest({ hostname: "127.0.0.1", port, path: pathname }, (response) => {
        response.pause();
        resolve({ request: pending, response });
      });
      pending.once("error", reject);
      pending.end();
    },
  );
}

describe("local Seedance reference server", () => {
  it("parses the single byte-range forms Seedance probes use", () => {
    expect(parseSingleByteRange(undefined, 10)).toBeUndefined();
    expect(parseSingleByteRange("bytes=2-5", 10)).toEqual({ start: 2, end: 5 });
    expect(parseSingleByteRange("bytes=7-", 10)).toEqual({ start: 7, end: 9 });
    expect(parseSingleByteRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseSingleByteRange("bytes=20-30", 10)).toBeNull();
    expect(parseSingleByteRange("bytes=0-1,4-5", 10)).toBeNull();
  });

  it("serves full, HEAD, and Range responses only through an unguessable path", async () => {
    const server = new LocalMediaServer();
    servers.push(server);
    const record = await server.stage(
      Buffer.from("0123456789"),
      "video",
      "video/mp4",
      5,
    );
    const port = await server.port();

    expect(record.publicPath).toMatch(
      /^\/show-maker-reference\/[A-Za-z0-9_-]{43}\.mp4$/,
    );

    const full = await request(port, record.publicPath);
    expect(full.status).toBe(200);
    expect(full.body.toString()).toBe("0123456789");
    expect(full.headers["accept-ranges"]).toBe("bytes");
    expect(full.headers["content-type"]).toBe("video/mp4");

    const partial = await request(port, record.publicPath, { range: "bytes=3-6" });
    expect(partial.status).toBe(206);
    expect(partial.body.toString()).toBe("3456");
    expect(partial.headers["content-range"]).toBe("bytes 3-6/10");

    const head = await request(port, record.publicPath, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toHaveLength(0);
    expect(head.headers["content-length"]).toBe("10");

    expect((await request(port, "/show-maker-reference/not-the-token")).status).toBe(404);
    expect((await request(port, record.publicPath.replace(/\.mp4$/, ""))).status).toBe(404);
    expect((await request(port, record.publicPath.replace(/\.mp4$/, ".webp"))).status).toBe(404);
    expect((await request(port, record.publicPath, { method: "POST" })).status).toBe(405);
  });

  it("returns 416 for invalid ranges and removes released files immediately", async () => {
    const server = new LocalMediaServer();
    servers.push(server);
    const record = await server.stage(Buffer.from("abcdef"), "audio", "audio/mpeg", 3);
    const port = await server.port();

    const invalid = await request(port, record.publicPath, { range: "bytes=99-100" });
    expect(invalid.status).toBe(416);
    expect(invalid.headers["content-range"]).toBe("bytes */6");

    expect(await server.release([record.stagingId])).toEqual({ released: 1, failed: 0 });
    expect(server.size).toBe(0);
    expect((await request(port, record.publicPath)).status).toBe(404);
  });

  it("reports only bounded, token-free reference access diagnostics", async () => {
    const server = new LocalMediaServer();
    servers.push(server);
    const record = await server.stage(Buffer.from("abcdef"), "image", "image/webp");
    const port = await server.port();

    await request(port, record.publicPath, {
      range: "bytes=0-0",
      probe: true,
    });
    await request(port, record.publicPath, { range: "bytes=0-5" });

    const summary = server.accessSummary([record.stagingId]);
    expect(summary).toContain("image/image/webp/6 bytes");
    expect(summary).toContain("probe requests: 1 (GET bytes=0-0 -> 206 completed x1)");
    expect(summary).toContain("unmarked requests: 1 (GET bytes=0-5 -> 206 completed x1)");
    expect(summary).not.toContain(record.stagingId);
    expect(summary).not.toContain(record.publicPath);
  });

  it("builds HTTPS URLs without exposing the internal staging ID", async () => {
    const server = new LocalMediaServer();
    servers.push(server);
    const record = await server.stage(Buffer.from("image"), "image", "image/webp");
    const resolved = server.resolve(record.stagingId, "https://random.trycloudflare.com");

    expect(resolved?.mediaUrl).toMatch(
      /^https:\/\/random\.trycloudflare\.com\/show-maker-reference\/[A-Za-z0-9_-]{43}\.webp$/,
    );
    expect(resolved?.mediaUrl).not.toContain(record.stagingId);
    expect(() => server.resolve(record.stagingId, "http://example.test")).toThrow("safe HTTPS");
  });

  it("revokes a capability immediately while an active reader winds down", async () => {
    const server = new LocalMediaServer();
    servers.push(server);
    const record = await server.stage(
      Buffer.alloc(8 * 1024 * 1024, 7),
      "video",
      "video/mp4",
      5,
    );
    const port = await server.port();
    const active = await openPausedRequest(port, record.publicPath);

    expect(await server.release([record.stagingId])).toEqual({ released: 1, failed: 0 });
    expect((await request(port, record.publicPath)).status).toBe(404);
    active.response.destroy();
    active.request.destroy();
  });

  it("sweeps abandoned staged files after their TTL", async () => {
    const server = new LocalMediaServer({ recordTtlMs: 20, sweepIntervalMs: 5 });
    servers.push(server);
    const record = await server.stage(Buffer.from("temporary"), "image", "image/png");
    const port = await server.port();

    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(server.size).toBe(0);
    expect((await request(port, record.publicPath)).status).toBe(404);
    await expect(access(record.filePath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
