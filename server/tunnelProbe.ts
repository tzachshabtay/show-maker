import { Resolver } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { isSeedanceReferenceExtension } from "./mediaFormats.ts";
import { isPublicIpAddress } from "./networkSafety.ts";

const QUICK_TUNNEL_ZONE = "trycloudflare.com";
const DEFAULT_DNS_DEADLINE_MS = 45_000;
const DEFAULT_DNS_RETRY_MS = 500;
const DEFAULT_DOH_AFTER_MS = 5_000;
const DEFAULT_RANGE_DEADLINE_MS = 15_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5_000;
const MAX_DOH_RESPONSE_BYTES = 256 * 1024;

export class TunnelProbeError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TunnelProbeError";
  }
}

export interface TunnelDnsOptions {
  deadlineMs?: number;
  retryMs?: number;
  dohAfterMs?: number;
}

export interface TunnelRangeOptions {
  deadlineMs?: number;
  retryMs?: number;
  requestTimeoutMs?: number;
}

export interface TunnelDnsDependencies {
  resolveAuthoritative?: (
    hostname: string,
    signal?: AbortSignal,
  ) => Promise<string[]>;
  resolveDoh?: (
    hostname: string,
    signal?: AbortSignal,
  ) => Promise<string[]>;
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface TunnelRangeDependencies {
  requestRange?: (
    mediaUrl: URL,
    address: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) => Promise<TunnelRangeResponse>;
  wait?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

export interface TunnelRangeResponse {
  status: number;
  acceptRanges?: string;
  contentRange?: string;
  body: Buffer;
}

function abortError(signal?: AbortSignal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new DOMException("The tunnel probe was cancelled.", "AbortError");
}

async function waitWithSignal(milliseconds: number, signal?: AbortSignal) {
  if (signal?.aborted) throw abortError(signal);
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, milliseconds);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

function parseQuickTunnelUrl(value: string, requireMediaPath: boolean) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TunnelProbeError("The automatic reference tunnel returned an invalid URL.");
  }
  const hostname = url.hostname.toLowerCase();
  const validHostname =
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/.test(hostname) &&
    hostname !== "api.trycloudflare.com" &&
    hostname !== "www.trycloudflare.com";
  const mediaPath = requireMediaPath
    ? /^\/show-maker-reference\/[A-Za-z0-9_-]{43}\.([a-z0-9]{1,8})$/.exec(
        url.pathname,
      )
    : undefined;
  const validPath = requireMediaPath
    ? Boolean(mediaPath?.[1] && isSeedanceReferenceExtension(mediaPath[1]))
    : url.pathname === "/";
  if (
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !validHostname ||
    !validPath
  ) {
    throw new TunnelProbeError("The automatic reference tunnel returned an unsafe URL.");
  }
  return url;
}

function validatePublicAddresses(addresses: string[]) {
  const unique = [...new Set(addresses)];
  if (unique.some((address) => isIP(address) !== 4 || !isPublicIpAddress(address))) {
    throw new TunnelProbeError("The automatic reference tunnel resolved to an unsafe address.");
  }
  return unique;
}

async function resolverOperation<T>(
  resolver: Resolver,
  operation: Promise<T>,
  signal?: AbortSignal,
) {
  const onAbort = () => resolver.cancel();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) onAbort();
  try {
    return await operation;
  } catch (error) {
    if (signal?.aborted) throw abortError(signal);
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

let authoritativeServers: string[] | undefined;
let authoritativeServersPromise: Promise<string[]> | undefined;

async function discoverAuthoritativeServers() {
  const resolver = new Resolver({ timeout: 1_500, tries: 2 });
  const names = await resolver.resolveNs(QUICK_TUNNEL_ZONE);
  const results = await Promise.allSettled(
    names.slice(0, 4).map(async (name) => {
      const child = new Resolver({ timeout: 1_500, tries: 2 });
      return await child.resolve4(name);
    }),
  );
  const addresses = validatePublicAddresses(
    results.flatMap((result) => result.status === "fulfilled" ? result.value : []),
  );
  if (!addresses.length) {
    throw new TunnelProbeError("Cloudflare's authoritative DNS servers could not be discovered.");
  }
  authoritativeServers = addresses;
  return addresses;
}

async function getAuthoritativeServers(signal?: AbortSignal) {
  if (authoritativeServers?.length) return authoritativeServers;
  authoritativeServersPromise ??= discoverAuthoritativeServers().catch((error) => {
    authoritativeServersPromise = undefined;
    throw error;
  });
  if (!signal) return await authoritativeServersPromise;
  if (signal.aborted) throw abortError(signal);
  return await Promise.race([
    authoritativeServersPromise,
    new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(abortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      authoritativeServersPromise?.finally(() => {
        signal.removeEventListener("abort", onAbort);
      }).catch(() => undefined);
    }),
  ]);
}

export async function resolveAuthoritativeTryCloudflare(
  hostname: string,
  signal?: AbortSignal,
) {
  const servers = await getAuthoritativeServers(signal);
  const results = await Promise.allSettled(
    servers.slice(0, 3).map(async (server) => {
      const resolver = new Resolver({ timeout: 1_000, tries: 1 });
      resolver.setServers([server]);
      try {
        return await resolverOperation(
          resolver,
          resolver.resolve4(hostname),
          signal,
        );
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (["ENODATA", "ENOTFOUND", "ESERVFAIL", "EREFUSED"].includes(code ?? "")) {
          return [];
        }
        throw error;
      }
    }),
  );
  const addresses = results.flatMap(
    (result) => result.status === "fulfilled" ? result.value : [],
  );
  return validatePublicAddresses(addresses);
}

interface DnsJsonResponse {
  Status?: unknown;
  Answer?: Array<{ name?: unknown; type?: unknown; data?: unknown }>;
}

async function readDnsJson(response: Response) {
  const text = await response.text();
  if (Buffer.byteLength(text) > MAX_DOH_RESPONSE_BYTES) {
    throw new TunnelProbeError("A public DNS resolver returned an oversized response.");
  }
  try {
    return JSON.parse(text) as DnsJsonResponse;
  } catch (error) {
    throw new TunnelProbeError("A public DNS resolver returned invalid data.", { cause: error });
  }
}

function addressesFromDnsJson(value: DnsJsonResponse, hostname: string) {
  if (value.Status !== 0 || !Array.isArray(value.Answer)) return [];
  const expectedName = `${hostname.toLowerCase()}.`;
  return validatePublicAddresses(
    value.Answer.flatMap((answer) => {
      if (
        answer.type !== 1 ||
        typeof answer.name !== "string" ||
        `${answer.name.toLowerCase().replace(/\.$/, "")}.` !== expectedName ||
        typeof answer.data !== "string"
      ) {
        return [];
      }
      return [answer.data];
    }),
  );
}

export async function resolveDohTryCloudflare(
  hostname: string,
  signal?: AbortSignal,
) {
  const endpoints = [
    `https://dns.google/resolve?name=${encodeURIComponent(hostname)}&type=A`,
    `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
  ];
  const results = await Promise.allSettled(endpoints.map(async (endpoint) => {
    const timeoutSignal = AbortSignal.timeout(DEFAULT_REQUEST_TIMEOUT_MS);
    const requestSignal = signal
      ? AbortSignal.any([signal, timeoutSignal])
      : timeoutSignal;
    const response = await fetch(endpoint, {
      headers: { Accept: "application/dns-json" },
      redirect: "error",
      signal: requestSignal,
    });
    if (!response.ok) return [];
    return addressesFromDnsJson(await readDnsJson(response), hostname);
  }));
  return validatePublicAddresses(
    results.flatMap((result) => result.status === "fulfilled" ? result.value : []),
  );
}

export async function waitForTryCloudflareAddresses(
  publicUrl: string,
  signal?: AbortSignal,
  options: TunnelDnsOptions = {},
  dependencies: TunnelDnsDependencies = {},
) {
  const url = parseQuickTunnelUrl(publicUrl, false);
  const deadlineMs = options.deadlineMs ?? DEFAULT_DNS_DEADLINE_MS;
  const retryMs = options.retryMs ?? DEFAULT_DNS_RETRY_MS;
  const dohAfterMs = options.dohAfterMs ?? DEFAULT_DOH_AFTER_MS;
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.wait ?? waitWithSignal;
  const resolveAuthoritative =
    dependencies.resolveAuthoritative ?? resolveAuthoritativeTryCloudflare;
  const resolveDoh = dependencies.resolveDoh ?? resolveDohTryCloudflare;
  const startedAt = now();
  let lastError: unknown;

  while (now() - startedAt < deadlineMs) {
    if (signal?.aborted) throw abortError(signal);
    try {
      const addresses = validatePublicAddresses(
        await resolveAuthoritative(url.hostname, signal),
      );
      if (addresses.length) return addresses;
    } catch (error) {
      lastError = error;
    }

    if (now() - startedAt >= dohAfterMs) {
      try {
        const addresses = validatePublicAddresses(
          await resolveDoh(url.hostname, signal),
        );
        if (addresses.length) return addresses;
      } catch (error) {
        lastError = error;
      }
    }
    await wait(Math.min(retryMs, Math.max(1, deadlineMs - (now() - startedAt))), signal);
  }

  throw new TunnelProbeError(
    `The automatic reference tunnel hostname did not become public in time.${lastError instanceof Error ? ` ${lastError.message}` : ""}`,
  );
}

export async function requestTunnelRange(
  mediaUrl: URL,
  address: string,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const safeMediaUrl = parseQuickTunnelUrl(mediaUrl.href, true);
  if (isIP(address) !== 4 || !isPublicIpAddress(address)) {
    throw new TunnelProbeError("The automatic reference tunnel resolved to an unsafe address.");
  }
  return await new Promise<TunnelRangeResponse>((resolve, reject) => {
    let settled = false;
    const finishWithError = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const request = httpsRequest(safeMediaUrl, {
      method: "GET",
      headers: {
        Range: "bytes=0-0",
        Connection: "close",
        "X-Show-Maker-Probe": "1",
      },
      agent: false,
      family: 4,
      servername: safeMediaUrl.hostname,
      signal,
      lookup(requestedHostname, _options, callback) {
        if (requestedHostname !== safeMediaUrl.hostname) {
          const error = Object.assign(new Error("Unexpected tunnel lookup hostname."), {
            code: "EPERM",
          });
          callback(error, "", 4);
          return;
        }
        callback(null, address, 4);
      },
    }, (response) => {
      const chunks: Buffer[] = [];
      let byteLength = 0;
      response.once("error", finishWithError);
      response.on("data", (chunk) => {
        if (settled) return;
        const bytes = Buffer.from(chunk);
        byteLength += bytes.byteLength;
        if (byteLength > 1) {
          finishWithError(
            new TunnelProbeError("The tunnel byte-range probe returned too much data."),
          );
          response.destroy();
          return;
        }
        chunks.push(bytes);
      });
      response.on("end", () => {
        if (settled) return;
        settled = true;
        resolve({
          status: response.statusCode ?? 0,
          acceptRanges: Array.isArray(response.headers["accept-ranges"])
            ? response.headers["accept-ranges"][0]
            : response.headers["accept-ranges"],
          contentRange: Array.isArray(response.headers["content-range"])
            ? response.headers["content-range"][0]
            : response.headers["content-range"],
          body: Buffer.concat(chunks, byteLength),
        });
      });
    });
    request.setTimeout(timeoutMs, () => {
      request.destroy(new TunnelProbeError("The tunnel byte-range probe timed out."));
    });
    request.once("error", finishWithError);
    request.end();
  });
}

function validRangeResponse(response: TunnelRangeResponse) {
  return response.status === 206 &&
    response.acceptRanges?.toLowerCase() === "bytes" &&
    /^bytes 0-0\/[1-9]\d*$/.test(response.contentRange ?? "") &&
    response.body.byteLength === 1;
}

export async function probeTryCloudflareMedia(
  mediaUrl: string,
  addresses: string[],
  signal?: AbortSignal,
  options: TunnelRangeOptions = {},
  dependencies: TunnelRangeDependencies = {},
) {
  const url = parseQuickTunnelUrl(mediaUrl, true);
  const safeAddresses = validatePublicAddresses(addresses);
  if (!safeAddresses.length) {
    throw new TunnelProbeError("The automatic reference tunnel has no public address.");
  }
  const deadlineMs = options.deadlineMs ?? DEFAULT_RANGE_DEADLINE_MS;
  const retryMs = options.retryMs ?? DEFAULT_DNS_RETRY_MS;
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const now = dependencies.now ?? Date.now;
  const wait = dependencies.wait ?? waitWithSignal;
  const requestRange = dependencies.requestRange ?? requestTunnelRange;
  const startedAt = now();
  let lastError: unknown;

  while (now() - startedAt < deadlineMs) {
    for (const address of safeAddresses) {
      if (signal?.aborted) throw abortError(signal);
      try {
        const response = await requestRange(url, address, requestTimeoutMs, signal);
        if (validRangeResponse(response)) return;
        lastError = new Error(`Tunnel probe returned HTTP ${response.status}.`);
      } catch (error) {
        lastError = error;
      }
    }
    await wait(Math.min(retryMs, Math.max(1, deadlineMs - (now() - startedAt))), signal);
  }
  throw new TunnelProbeError(
    `The automatic reference tunnel could not serve reference media.${lastError instanceof Error ? ` ${lastError.message}` : ""}`,
  );
}
