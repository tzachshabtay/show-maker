import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  probeTryCloudflareMedia,
  requestTunnelRange,
  TunnelProbeError,
  waitForTryCloudflareAddresses,
  type TunnelRangeDependencies,
  type TunnelRangeResponse,
} from "./tunnelProbe";

const { httpsRequestMock } = vi.hoisted(() => ({
  httpsRequestMock: vi.fn(),
}));

vi.mock("node:https", () => ({ request: httpsRequestMock }));

const publicTunnelUrl = "https://fresh-tunnel.trycloudflare.com/";
const mediaToken = "A".repeat(43);
const mediaUrl = `https://fresh-tunnel.trycloudflare.com/show-maker-reference/${mediaToken}.webp`;
const publicAddress = "104.16.230.132";
type RequestRange = NonNullable<TunnelRangeDependencies["requestRange"]>;

function simulatedClock() {
  let current = 0;
  return {
    now: () => current,
    wait: vi.fn(async (milliseconds: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw signal.reason;
      current += milliseconds;
    }),
  };
}

const validRangeResponse = (): TunnelRangeResponse => ({
  status: 206,
  acceptRanges: "bytes",
  contentRange: "bytes 0-0/128",
  body: Buffer.from("x"),
});

describe("Quick Tunnel DNS readiness", () => {
  it("polls authoritative DNS until the generated hostname appears", async () => {
    const clock = simulatedClock();
    const resolveAuthoritative = vi
      .fn<(hostname: string, signal?: AbortSignal) => Promise<string[]>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([publicAddress]);
    const resolveDoh = vi.fn(async () => ["104.16.231.132"]);

    await expect(waitForTryCloudflareAddresses(
      publicTunnelUrl,
      undefined,
      { deadlineMs: 20, retryMs: 5, dohAfterMs: 15 },
      { ...clock, resolveAuthoritative, resolveDoh },
    )).resolves.toEqual([publicAddress]);

    expect(resolveAuthoritative).toHaveBeenCalledTimes(2);
    expect(resolveAuthoritative).toHaveBeenCalledWith(
      "fresh-tunnel.trycloudflare.com",
      undefined,
    );
    expect(resolveDoh).not.toHaveBeenCalled();
    expect(clock.wait).toHaveBeenCalledOnce();
  });

  it("falls back to DoH when authoritative DNS is unavailable", async () => {
    const clock = simulatedClock();
    const resolveAuthoritative = vi.fn(async () => {
      throw new Error("UDP DNS is blocked");
    });
    const resolveDoh = vi.fn(async () => [publicAddress]);

    await expect(waitForTryCloudflareAddresses(
      publicTunnelUrl,
      undefined,
      { deadlineMs: 20, retryMs: 5, dohAfterMs: 0 },
      { ...clock, resolveAuthoritative, resolveDoh },
    )).resolves.toEqual([publicAddress]);

    expect(resolveAuthoritative).toHaveBeenCalledOnce();
    expect(resolveDoh).toHaveBeenCalledWith(
      "fresh-tunnel.trycloudflare.com",
      undefined,
    );
    expect(clock.wait).not.toHaveBeenCalled();
  });

  it.each([
    "http://fresh-tunnel.trycloudflare.com/",
    "https://user@fresh-tunnel.trycloudflare.com/",
    "https://fresh-tunnel.trycloudflare.com:444/",
    "https://fresh-tunnel.trycloudflare.com/not-root",
    "https://fresh-tunnel.trycloudflare.com/?leak=1",
    "https://fresh-tunnel.trycloudflare.com/#fragment",
    "https://api.trycloudflare.com/",
    "https://fresh-tunnel.trycloudflare.com.evil.example/",
  ])("rejects an unsafe public tunnel URL before DNS resolution: %s", async (url) => {
    const resolveAuthoritative = vi.fn(async () => [publicAddress]);

    await expect(waitForTryCloudflareAddresses(
      url,
      undefined,
      { deadlineMs: 10 },
      { resolveAuthoritative },
    )).rejects.toBeInstanceOf(TunnelProbeError);

    expect(resolveAuthoritative).not.toHaveBeenCalled();
  });

  it("rejects a private authoritative answer", async () => {
    const clock = simulatedClock();
    const resolveAuthoritative = vi.fn(async () => ["127.0.0.1"]);
    const resolveDoh = vi.fn(async () => ["10.0.0.1"]);

    await expect(waitForTryCloudflareAddresses(
      publicTunnelUrl,
      undefined,
      { deadlineMs: 1, retryMs: 1, dohAfterMs: 10 },
      { ...clock, resolveAuthoritative, resolveDoh },
    )).rejects.toThrow("unsafe address");
  });
});

describe("Quick Tunnel byte-range readiness", () => {
  it("handles an oversized upstream response without an unhandled response error", async () => {
    const response = Object.assign(new EventEmitter(), {
      statusCode: 502,
      headers: {},
      destroy: vi.fn(),
    });
    response.destroy.mockImplementation(() => {
      response.emit("error", new Error("response stream closed"));
      return response as unknown as IncomingMessage;
    });
    const request = Object.assign(new EventEmitter(), {
      setTimeout: vi.fn(),
      end: vi.fn(),
      destroy: vi.fn(),
    });
    request.destroy.mockImplementation((error?: Error) => {
      if (error) {
        request.emit("error", error);
        response.emit("error", error);
      }
      return request as unknown as ClientRequest;
    });
    httpsRequestMock.mockImplementation((
      _url: URL,
      _options: unknown,
      onResponse: (value: IncomingMessage) => void,
    ) => {
      request.end.mockImplementation(() => {
        queueMicrotask(() => {
          onResponse(response as unknown as IncomingMessage);
          response.emit("data", Buffer.from("Cloudflare error page"));
        });
        return request as unknown as ClientRequest;
      });
      return request as unknown as ClientRequest;
    });

    await expect(requestTunnelRange(
      new URL(mediaUrl),
      publicAddress,
      1_000,
    )).rejects.toThrow("too much data");

    expect(response.destroy).toHaveBeenCalledOnce();
    expect(response.listenerCount("error")).toBe(0);
    expect(httpsRequestMock.mock.calls[0]?.[1]).toMatchObject({
      headers: {
        Range: "bytes=0-0",
        "X-Show-Maker-Probe": "1",
      },
    });
  });

  it("accepts a .webp capability URL with a strict one-byte Range response", async () => {
    const requestRange = vi.fn<RequestRange>(async () => validRangeResponse());

    await expect(probeTryCloudflareMedia(
      mediaUrl,
      [publicAddress],
      undefined,
      { deadlineMs: 20, requestTimeoutMs: 7 },
      { requestRange },
    )).resolves.toBeUndefined();

    expect(requestRange).toHaveBeenCalledOnce();
    const [url, address, timeout, signal] = requestRange.mock.calls[0];
    expect(url).toBeInstanceOf(URL);
    expect(url.href).toBe(mediaUrl);
    expect(address).toBe(publicAddress);
    expect(timeout).toBe(7);
    expect(signal).toBeUndefined();
  });

  it.each([
    ["wrong status", { ...validRangeResponse(), status: 200 }],
    ["missing range support", { ...validRangeResponse(), acceptRanges: undefined }],
    ["wrong content range", { ...validRangeResponse(), contentRange: "bytes 1-1/128" }],
    ["empty body", { ...validRangeResponse(), body: Buffer.alloc(0) }],
    ["oversized body", { ...validRangeResponse(), body: Buffer.from("xx") }],
  ] satisfies Array<[string, TunnelRangeResponse]>) (
    "rejects a response with %s",
    async (_label, response) => {
      const clock = simulatedClock();
      const requestRange = vi.fn(async () => response);

      await expect(probeTryCloudflareMedia(
        mediaUrl,
        [publicAddress],
        undefined,
        { deadlineMs: 1, retryMs: 1, requestTimeoutMs: 7 },
        { ...clock, requestRange },
      )).rejects.toThrow("could not serve reference media");

      expect(requestRange).toHaveBeenCalledOnce();
    },
  );

  it.each([
    "http://fresh-tunnel.trycloudflare.com/show-maker-reference/" + mediaToken + ".webp",
    "https://fresh-tunnel.trycloudflare.com/show-maker-reference/short.webp",
    "https://fresh-tunnel.trycloudflare.com/other/" + mediaToken + ".webp",
    "https://fresh-tunnel.trycloudflare.com/show-maker-reference/" + mediaToken,
    "https://fresh-tunnel.trycloudflare.com/show-maker-reference/" + mediaToken + ".webp.png",
    "https://fresh-tunnel.trycloudflare.com/show-maker-reference/" + mediaToken + ".exe",
    "https://fresh-tunnel.trycloudflare.com/show-maker-reference/" + mediaToken + ".webp?download=1",
    "https://fresh-tunnel.trycloudflare.com.evil.example/show-maker-reference/" + mediaToken + ".webp",
  ])("rejects an unsafe media URL before opening a request: %s", async (url) => {
    const requestRange = vi.fn(async () => validRangeResponse());

    await expect(probeTryCloudflareMedia(
      url,
      [publicAddress],
      undefined,
      { deadlineMs: 10 },
      { requestRange },
    )).rejects.toBeInstanceOf(TunnelProbeError);

    expect(requestRange).not.toHaveBeenCalled();
  });

  it.each([
    ["private", ["127.0.0.1"]],
    ["mixed public and private", [publicAddress, "10.0.0.1"]],
    ["mapped private IPv4", ["::ffff:127.0.0.1"]],
    ["NAT64", ["64:ff9b::7f00:1"]],
  ])("rejects %s addresses without opening a request", async (_label, addresses) => {
    const requestRange = vi.fn(async () => validRangeResponse());

    await expect(probeTryCloudflareMedia(
      mediaUrl,
      addresses,
      undefined,
      { deadlineMs: 10 },
      { requestRange },
    )).rejects.toThrow("unsafe address");

    expect(requestRange).not.toHaveBeenCalled();
  });
});

describe("Quick Tunnel probe cancellation", () => {
  it("stops DNS polling when the caller aborts", async () => {
    const controller = new AbortController();
    const cancellation = new DOMException("generation cancelled", "AbortError");
    const resolveAuthoritative = vi.fn(async (_hostname: string, signal?: AbortSignal) =>
      await new Promise<string[]>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));

    const pending = waitForTryCloudflareAddresses(
      publicTunnelUrl,
      controller.signal,
      { deadlineMs: 100 },
      { resolveAuthoritative },
    );
    controller.abort(cancellation);

    await expect(pending).rejects.toBe(cancellation);
    expect(resolveAuthoritative).toHaveBeenCalledOnce();
  });

  it("does not start a Range request when already aborted", async () => {
    const controller = new AbortController();
    const cancellation = new DOMException("generation cancelled", "AbortError");
    controller.abort(cancellation);
    const requestRange = vi.fn(async () => validRangeResponse());

    await expect(probeTryCloudflareMedia(
      mediaUrl,
      [publicAddress],
      controller.signal,
      { deadlineMs: 10 },
      { requestRange },
    )).rejects.toBe(cancellation);

    expect(requestRange).not.toHaveBeenCalled();
  });
});
