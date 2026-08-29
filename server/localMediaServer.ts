import { createReadStream, type ReadStream } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { seedanceReferenceExtension } from "./mediaFormats.ts";

export type LocalMediaKind = "image" | "audio" | "video";

export interface LocalMediaRecord {
  stagingId: string;
  mediaKind: LocalMediaKind;
  mimeType: string;
  durationSeconds?: number;
  /** Original audio bytes before provider-only minimum-duration padding. */
  sourceBytes?: Buffer;
  sourceMimeType?: string;
  byteLength: number;
  filePath: string;
  publicPath: string;
  expiresAt: number;
  activeReaders: number;
  pendingDelete: boolean;
  accessEvents: LocalMediaAccessEvent[];
}

export interface LocalMediaAccessEvent {
  source: "probe" | "unmarked";
  method: "GET" | "HEAD";
  range: string;
  status: 200 | 206 | 416;
  outcome: "pending" | "completed" | "aborted";
}

export interface LocalMediaServerOptions {
  recordTtlMs?: number;
  sweepIntervalMs?: number;
}

export interface ParsedByteRange {
  start: number;
  end: number;
}

function isLoopbackAddress(address?: string) {
  return address === "127.0.0.1" ||
    address === "::1" ||
    address === "::ffff:127.0.0.1";
}

export function parseSingleByteRange(
  value: string | undefined,
  size: number,
): ParsedByteRange | undefined | null {
  if (value === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || size < 1) return null;

  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    return { start: Math.max(0, size - suffixLength), end: size - 1 };
  }

  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    requestedEnd < start ||
    start >= size
  ) {
    return null;
  }
  return { start, end: Math.min(requestedEnd, size - 1) };
}

function sendNotFound(response: ServerResponse) {
  response.writeHead(404, {
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end("Not found");
}

function sendMethodNotAllowed(response: ServerResponse) {
  response.writeHead(405, {
    Allow: "GET, HEAD",
    "Cache-Control": "no-store",
    "Content-Type": "text/plain; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
  });
  response.end("Method not allowed");
}

export class LocalMediaServer {
  private server?: Server;
  private startPromise?: Promise<number>;
  private directory?: string;
  private readonly recordsById = new Map<string, LocalMediaRecord>();
  private readonly recordsByPath = new Map<string, LocalMediaRecord>();
  private readonly activeStreams = new Set<ReadStream>();
  private readonly recordTtlMs: number;
  private readonly sweepIntervalMs: number;
  private sweepTimer?: ReturnType<typeof setInterval>;

  constructor(options: LocalMediaServerOptions = {}) {
    this.recordTtlMs = options.recordTtlMs ?? 6 * 60 * 60 * 1000;
    this.sweepIntervalMs = options.sweepIntervalMs ?? 5 * 60 * 1000;
  }

  async port() {
    return this.ensureStarted();
  }

  get size() {
    return this.recordsById.size;
  }

  has(stagingId: string) {
    return this.recordsById.has(stagingId);
  }

  accessSummary(stagingIds: Iterable<string>) {
    const records = [...stagingIds]
      .map((stagingId) => this.recordsById.get(stagingId))
      .filter((record): record is LocalMediaRecord => Boolean(record));
    const events = records.flatMap((record) => record.accessEvents);
    const summarize = (source: LocalMediaAccessEvent["source"]) => {
      const matching = events.filter((event) => event.source === source);
      if (!matching.length) return `${source} requests: 0`;
      const shapes = new Map<string, number>();
      for (const event of matching) {
        const shape = `${event.method} ${event.range} -> ${event.status} ${event.outcome}`;
        shapes.set(shape, (shapes.get(shape) ?? 0) + 1);
      }
      return `${source} requests: ${matching.length} (${[...shapes]
        .map(([shape, count]) => `${shape} x${count}`)
        .join(", ")})`;
    };
    const formats = records
      .map((record) => `${record.mediaKind}/${record.mimeType}/${record.byteLength} bytes`)
      .join(", ");
    return `${formats || "no active records"}; ${summarize("probe")}; ${summarize("unmarked")}`;
  }

  async stage(
    bytes: Buffer,
    mediaKind: LocalMediaKind,
    mimeType: string,
    durationSeconds?: number,
    sourceBytes?: Buffer,
    sourceMimeType?: string,
  ) {
    const extension = seedanceReferenceExtension(mimeType, mediaKind);
    if (!extension) {
      throw new Error(`Unsupported ${mediaKind} reference Content-Type: ${mimeType}.`);
    }
    await this.ensureStarted();
    if (!this.directory) throw new Error("Local reference server did not initialize storage.");

    const stagingId = randomBytes(24).toString("base64url");
    const accessToken = randomBytes(32).toString("base64url");
    const filePath = path.join(this.directory, stagingId);
    const publicPath = `/show-maker-reference/${accessToken}.${extension}`;
    try {
      await writeFile(filePath, bytes, { mode: 0o600, flag: "wx" });
    } catch (error) {
      await rm(filePath, { force: true }).catch(() => undefined);
      throw error;
    }
    const record: LocalMediaRecord = {
      stagingId,
      mediaKind,
      mimeType,
      durationSeconds,
      sourceBytes,
      sourceMimeType,
      byteLength: bytes.byteLength,
      filePath,
      publicPath,
      expiresAt: Date.now() + this.recordTtlMs,
      activeReaders: 0,
      pendingDelete: false,
      accessEvents: [],
    };
    this.recordsById.set(stagingId, record);
    this.recordsByPath.set(publicPath, record);
    return record;
  }

  resolve(stagingId: string, publicBaseUrl: string) {
    const record = this.recordsById.get(stagingId);
    if (!record) return undefined;
    const base = new URL(publicBaseUrl);
    if (base.protocol !== "https:" || base.username || base.password) {
      throw new Error("The local reference tunnel did not provide a safe HTTPS URL.");
    }
    return {
      mediaKind: record.mediaKind,
      mediaUrl: new URL(record.publicPath, `${base.origin}/`).href,
      durationSeconds: record.durationSeconds,
      sourceBytes: record.sourceBytes,
      sourceMimeType: record.sourceMimeType,
    };
  }

  async release(stagingIds: string[]) {
    let released = 0;
    let failed = 0;
    const results = await Promise.allSettled(stagingIds.map(async (stagingId) => {
      const record = this.recordsById.get(stagingId);
      if (!record) return false;
      this.revoke(record);
      if (record.activeReaders === 0) await this.deleteRecordFile(record);
      return true;
    }));
    for (const result of results) {
      if (result.status === "fulfilled") {
        if (result.value) released += 1;
      } else {
        failed += 1;
      }
    }
    return { released, failed };
  }

  async close() {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    for (const record of this.recordsById.values()) this.revoke(record);
    for (const stream of this.activeStreams) stream.destroy();
    this.activeStreams.clear();
    const server = this.server;
    this.server = undefined;
    this.startPromise = undefined;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    if (this.directory) {
      await rm(this.directory, { recursive: true, force: true });
      this.directory = undefined;
    }
    this.recordsById.clear();
    this.recordsByPath.clear();
  }

  private revoke(record: LocalMediaRecord) {
    this.recordsById.delete(record.stagingId);
    this.recordsByPath.delete(record.publicPath);
    record.pendingDelete = true;
  }

  private async deleteRecordFile(record: LocalMediaRecord) {
    await rm(record.filePath, { force: true });
    record.pendingDelete = false;
  }

  private async sweepExpiredRecords() {
    const now = Date.now();
    const expired = [...this.recordsById.values()].filter(
      (record) => record.expiresAt <= now,
    );
    await Promise.allSettled(expired.map(async (record) => {
      this.revoke(record);
      if (record.activeReaders === 0) await this.deleteRecordFile(record);
    }));
  }

  private ensureStarted() {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.start().catch(async (error) => {
      this.startPromise = undefined;
      const server = this.server;
      this.server = undefined;
      if (server?.listening) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      if (this.directory) {
        await rm(this.directory, { recursive: true, force: true }).catch(() => undefined);
        this.directory = undefined;
      }
      throw error;
    });
    return this.startPromise;
  }

  private async start() {
    this.directory = await mkdtemp(path.join(tmpdir(), "show-maker-tunnel-"));
    this.server = createServer((request, response) => {
      void this.handleRequest(request, response);
    });
    return new Promise<number>((resolve, reject) => {
      const server = this.server as Server;
      const onError = (error: Error) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        if (!address || typeof address === "string") {
          reject(new Error("Local reference server did not receive a TCP port."));
          return;
        }
        resolve(address.port);
        this.sweepTimer = setInterval(() => {
          void this.sweepExpiredRecords();
        }, this.sweepIntervalMs);
        this.sweepTimer.unref?.();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse) {
    if (!isLoopbackAddress(request.socket.remoteAddress)) {
      sendNotFound(response);
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      sendMethodNotAllowed(response);
      return;
    }
    let pathname: string;
    try {
      pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      sendNotFound(response);
      return;
    }
    const record = this.recordsByPath.get(pathname);
    if (!record || record.expiresAt <= Date.now()) {
      if (record) {
        this.revoke(record);
        if (record.activeReaders === 0) {
          void this.deleteRecordFile(record).catch(() => undefined);
        }
      }
      sendNotFound(response);
      return;
    }

    const rawRange = request.headers.range;
    const rangeHeader = Array.isArray(rawRange) ? rawRange[0] : rawRange;
    const range = parseSingleByteRange(
      rangeHeader,
      record.byteLength,
    );
    const normalizedRange = rangeHeader?.trim();
    const rangeShape = normalizedRange === undefined
      ? "none"
      : normalizedRange.length <= 64 && /^bytes=(?:\d*-\d*)(?:,\s*\d*-\d*)*$/.test(normalizedRange)
        ? normalizedRange
        : "invalid";
    const source: LocalMediaAccessEvent["source"] =
      request.headers["x-show-maker-probe"] === "1" ? "probe" : "unmarked";
    if (range === null) {
      const accessEvent: LocalMediaAccessEvent = {
        source,
        method: request.method,
        range: rangeShape,
        status: 416,
        outcome: "pending",
      };
      record.accessEvents.push(accessEvent);
      if (record.accessEvents.length > 16) record.accessEvents.shift();
      response.once("finish", () => {
        accessEvent.outcome = "completed";
      });
      response.once("close", () => {
        if (accessEvent.outcome === "pending") accessEvent.outcome = "aborted";
      });
      response.writeHead(416, {
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
        "Content-Range": `bytes */${record.byteLength}`,
        "X-Content-Type-Options": "nosniff",
      });
      response.end();
      return;
    }

    const start = range?.start ?? 0;
    const end = range?.end ?? record.byteLength - 1;
    const headers: Record<string, string | number> = {
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
      "Content-Length": end - start + 1,
      "Content-Type": record.mimeType,
      "X-Content-Type-Options": "nosniff",
    };
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${record.byteLength}`;
    const status = range ? 206 : 200;
    const accessEvent: LocalMediaAccessEvent = {
      source,
      method: request.method,
      range: rangeShape,
      status,
      outcome: "pending",
    };
    record.accessEvents.push(accessEvent);
    if (record.accessEvents.length > 16) record.accessEvents.shift();
    response.once("finish", () => {
      accessEvent.outcome = "completed";
    });
    response.once("close", () => {
      if (accessEvent.outcome === "pending") accessEvent.outcome = "aborted";
    });
    response.writeHead(status, headers);
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    const stream = createReadStream(record.filePath, { start, end });
    record.activeReaders += 1;
    this.activeStreams.add(stream);
    let finalized = false;
    const finalize = () => {
      if (finalized) return;
      finalized = true;
      this.activeStreams.delete(stream);
      record.activeReaders = Math.max(0, record.activeReaders - 1);
      if (record.pendingDelete && record.activeReaders === 0) {
        void this.deleteRecordFile(record).catch(() => undefined);
      }
    };
    stream.once("close", finalize);
    stream.once("error", () => response.destroy());
    response.once("close", () => {
      if (!stream.closed) stream.destroy();
    });
    stream.pipe(response);
  }
}
