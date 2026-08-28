import {
  spawn as spawnProcess,
  type ChildProcess,
  type SpawnOptions,
} from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const PINNED_CLOUDFLARED_VERSION = "2026.8.2";
const PINNED_DOWNLOAD_BASE =
  `https://github.com/cloudflare/cloudflared/releases/download/${PINNED_CLOUDFLARED_VERSION}`;
const DEFAULT_STARTUP_TIMEOUT_MS = 30_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_CLOUDFLARED_ASSET_BYTES = 80 * 1024 * 1024;
const MAX_EXTRACTED_BINARY_BYTES = 80 * 1024 * 1024;
const MAX_STARTUP_LOG_BYTES = 64 * 1024;

export type QuickTunnelErrorCode =
  | "unsupported-platform"
  | "download-failed"
  | "integrity-check-failed"
  | "install-failed"
  | "invalid-port"
  | "port-conflict"
  | "start-failed"
  | "start-timeout"
  | "process-exited";

export class QuickTunnelError extends Error {
  constructor(
    message: string,
    readonly code: QuickTunnelErrorCode,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "QuickTunnelError";
  }
}

export interface CloudflaredReleaseAsset {
  name: string;
  downloadUrl: string;
  sha256: string;
  size: number;
}

const PINNED_CLOUDFLARED_ASSETS: Readonly<
  Record<string, CloudflaredReleaseAsset>
> = Object.freeze({
  "cloudflared-darwin-amd64.tgz": Object.freeze({
    name: "cloudflared-darwin-amd64.tgz",
    downloadUrl: `${PINNED_DOWNLOAD_BASE}/cloudflared-darwin-amd64.tgz`,
    sha256: "f1727723c586500e2092368ae21871b3df7ddfd2cb097f22d81bee4a9c458bb4",
    size: 21_116_242,
  }),
  "cloudflared-darwin-arm64.tgz": Object.freeze({
    name: "cloudflared-darwin-arm64.tgz",
    downloadUrl: `${PINNED_DOWNLOAD_BASE}/cloudflared-darwin-arm64.tgz`,
    sha256: "9042c2c5d8b2de78e60f313d5fb31b6c5c1cebde787a3caf1f2c9588084ac442",
    size: 19_214_189,
  }),
  "cloudflared-linux-amd64": Object.freeze({
    name: "cloudflared-linux-amd64",
    downloadUrl: `${PINNED_DOWNLOAD_BASE}/cloudflared-linux-amd64`,
    sha256: "fcfb02b575a52ca1af2e3267af4e1517bcdeb30ac48c834c69abaed3c0576ad2",
    size: 39_799_316,
  }),
  "cloudflared-linux-arm64": Object.freeze({
    name: "cloudflared-linux-arm64",
    downloadUrl: `${PINNED_DOWNLOAD_BASE}/cloudflared-linux-arm64`,
    sha256: "7747d94570fb390cf47dcb4f9555c193c6355cda9793f0d878d9049e5d6a7790",
    size: 37_404_344,
  }),
  "cloudflared-windows-amd64.exe": Object.freeze({
    name: "cloudflared-windows-amd64.exe",
    downloadUrl: `${PINNED_DOWNLOAD_BASE}/cloudflared-windows-amd64.exe`,
    sha256: "c29eee2b121f5436a642eed69fd9767da7e7b8c510fa50aaa130337f931357b5",
    size: 54_893_480,
  }),
});

export interface CloudflaredInstallation {
  binaryPath: string;
  configPath: string;
  version: string;
  assetName: string;
  assetSha256: string;
}

export interface CloudflaredBinaryOptions {
  fetchImpl?: typeof fetch;
  platform?: NodeJS.Platform;
  architecture?: string;
  cacheDirectory?: string;
  downloadTimeoutMs?: number;
  signal?: AbortSignal;
  /** @internal Deterministic test seam. Rejected outside Vitest. */
  testOnlyAsset?: CloudflaredReleaseAsset;
}

type SpawnCloudflared = (
  executable: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface QuickTunnelManagerOptions extends CloudflaredBinaryOptions {
  spawnImpl?: SpawnCloudflared;
  ensureBinary?: (signal?: AbortSignal) => Promise<CloudflaredInstallation>;
  startupTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface QuickTunnelLease {
  publicUrl: string;
  release(): Promise<void>;
}

interface ActiveTunnel {
  port: number;
  publicUrl: string;
  child: ChildProcess;
  leaseCount: number;
}

interface StartingTunnel {
  port: number;
  promise: Promise<ActiveTunnel>;
}

const sha256 = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const isNotFound = (error: unknown) =>
  (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

const hasChildExited = (child: ChildProcess) =>
  child.exitCode != null || child.signalCode != null;

function validatePositiveTimeout(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 30 * 60 * 1000) {
    throw new QuickTunnelError(
      `${label} must be between 0 and 1800000 milliseconds.`,
      "start-failed",
    );
  }
  return value;
}

function validateDownloadTimeout(value: number): number {
  if (!Number.isFinite(value) || value < 1 || value > 10 * 60 * 1000) {
    throw new QuickTunnelError(
      "cloudflared download timeout must be between 1 and 600000 milliseconds.",
      "download-failed",
    );
  }
  return value;
}

export function resolveCloudflaredAssetName(
  platform: NodeJS.Platform,
  architecture: string,
): string {
  const key = `${platform}/${architecture}`;
  const assetNames: Record<string, string> = {
    "darwin/x64": "cloudflared-darwin-amd64.tgz",
    "darwin/arm64": "cloudflared-darwin-arm64.tgz",
    "linux/x64": "cloudflared-linux-amd64",
    "linux/arm64": "cloudflared-linux-arm64",
    "win32/x64": "cloudflared-windows-amd64.exe",
  };
  const assetName = assetNames[key];
  if (!assetName) {
    throw new QuickTunnelError(
      `Cloudflare Quick Tunnels are not supported on ${platform}/${architecture}.`,
      "unsupported-platform",
    );
  }
  return assetName;
}

function defaultCacheDirectory(platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return path.join(homedir(), "Library", "Caches", "Show Maker", "cloudflared");
  }
  if (platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA?.trim();
    return path.join(
      localAppData || path.join(homedir(), "AppData", "Local"),
      "Show Maker",
      "cloudflared",
    );
  }
  const xdgCache = process.env.XDG_CACHE_HOME?.trim();
  return path.join(xdgCache || path.join(homedir(), ".cache"), "show-maker", "cloudflared");
}

async function readLimitedResponse(
  response: Response,
  maximumBytes: number,
  expectedBytes?: number,
): Promise<Buffer> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > 0 &&
    declaredLength > maximumBytes
  ) {
    throw new QuickTunnelError(
      "The cloudflared download exceeds the safe size limit.",
      "download-failed",
    );
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new QuickTunnelError(
      "The cloudflared download returned no readable body.",
      "download-failed",
    );
  }

  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    byteLength += value.byteLength;
    if (byteLength > maximumBytes) {
      await reader.cancel().catch(() => undefined);
      throw new QuickTunnelError(
        "The cloudflared download exceeds the safe size limit.",
        "download-failed",
      );
    }
    chunks.push(value);
  }

  if (expectedBytes !== undefined && byteLength !== expectedBytes) {
    throw new QuickTunnelError(
      "The cloudflared download size does not match GitHub release metadata.",
      "integrity-check-failed",
    );
  }
  return Buffer.concat(chunks, byteLength);
}

async function readRegularFile(
  filePath: string,
  maximumBytes: number,
): Promise<Buffer | undefined> {
  try {
    const stats = await lstat(filePath);
    if (!stats.isFile() || stats.isSymbolicLink()) return undefined;
    if (
      !Number.isSafeInteger(stats.size) ||
      stats.size < 0 ||
      stats.size > maximumBytes
    ) {
      return undefined;
    }
    return await readFile(filePath);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function atomicWrite(
  filePath: string,
  contents: Uint8Array,
  mode: number,
): Promise<void> {
  const directory = path.dirname(filePath);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = path.join(
    directory,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporaryPath, "wx", mode);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    try {
      await rename(temporaryPath, filePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EEXIST" && code !== "EPERM") {
        throw error;
      }

      // Windows does not consistently replace an existing destination with
      // rename(). Preserve the old file until the verified replacement lands.
      const backupPath = path.join(
        directory,
        `.${path.basename(filePath)}.${randomBytes(8).toString("hex")}.old`,
      );
      let movedExistingFile = false;
      try {
        await rename(filePath, backupPath);
        movedExistingFile = true;
      } catch (backupError) {
        if (!isNotFound(backupError)) throw error;
      }
      try {
        await rename(temporaryPath, filePath);
      } catch (replacementError) {
        if (movedExistingFile) {
          await rename(backupPath, filePath).catch(() => undefined);
        }
        throw replacementError;
      }
      if (movedExistingFile) await rm(backupPath, { force: true });
    }
    if (process.platform !== "win32") await chmod(filePath, mode);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function parseTarOctal(field: Uint8Array): number {
  const raw = Buffer.from(field)
    .toString("ascii")
    .replace(/\0.*$/s, "")
    .trim();
  if (!/^[0-7]+$/.test(raw)) return Number.NaN;
  return Number.parseInt(raw, 8);
}

function extractCloudflaredFromTarGzip(archive: Uint8Array): Buffer {
  let tar: Buffer;
  try {
    tar = gunzipSync(archive, { maxOutputLength: MAX_EXTRACTED_BINARY_BYTES });
  } catch (error) {
    throw new QuickTunnelError(
      "The verified cloudflared archive could not be decompressed.",
      "install-failed",
      { cause: error },
    );
  }

  let offset = 0;
  let binary: Buffer | undefined;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;

    const storedChecksum = parseTarOctal(header.subarray(148, 156));
    const checksumHeader = Buffer.from(header);
    checksumHeader.fill(0x20, 148, 156);
    const calculatedChecksum = checksumHeader.reduce((sum, byte) => sum + byte, 0);
    if (!Number.isFinite(storedChecksum) || storedChecksum !== calculatedChecksum) {
      throw new QuickTunnelError(
        "The cloudflared archive has an invalid tar checksum.",
        "install-failed",
      );
    }

    const name = header.subarray(0, 100).toString("utf8").replace(/\0.*$/s, "");
    const prefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/s, "");
    const entryName = prefix ? `${prefix}/${name}` : name;
    const normalizedName = path.posix.normalize(entryName);
    if (
      !entryName ||
      entryName.includes("\\") ||
      path.posix.isAbsolute(entryName) ||
      normalizedName === ".." ||
      normalizedName.startsWith("../")
    ) {
      throw new QuickTunnelError(
        "The cloudflared archive contains an unsafe entry path.",
        "install-failed",
      );
    }

    const entrySize = parseTarOctal(header.subarray(124, 136));
    if (!Number.isSafeInteger(entrySize) || entrySize < 0) {
      throw new QuickTunnelError(
        "The cloudflared archive contains an invalid entry size.",
        "install-failed",
      );
    }
    const contentStart = offset + 512;
    const contentEnd = contentStart + entrySize;
    if (contentEnd > tar.length) {
      throw new QuickTunnelError(
        "The cloudflared archive is truncated.",
        "install-failed",
      );
    }

    const type = String.fromCharCode(header[156] ?? 0);
    if (
      (type === "0" || type === "\0") &&
      path.posix.basename(normalizedName) === "cloudflared"
    ) {
      if (binary) {
        throw new QuickTunnelError(
          "The cloudflared archive contains multiple executable candidates.",
          "install-failed",
        );
      }
      if (entrySize <= 0 || entrySize > MAX_EXTRACTED_BINARY_BYTES) {
        throw new QuickTunnelError(
          "The cloudflared executable has an invalid size.",
          "install-failed",
        );
      }
      binary = Buffer.from(tar.subarray(contentStart, contentEnd));
    }
    offset = contentStart + Math.ceil(entrySize / 512) * 512;
  }

  if (!binary) {
    throw new QuickTunnelError(
      "The cloudflared archive does not contain the expected executable.",
      "install-failed",
    );
  }
  return binary;
}

async function downloadVerifiedAsset(
  fetchImpl: typeof fetch,
  asset: CloudflaredReleaseAsset,
  timeoutMs: number,
  externalSignal?: AbortSignal,
): Promise<Buffer> {
  const timeoutController = new AbortController();
  const timeout = setTimeout(
    () => timeoutController.abort(new Error("cloudflared download timed out")),
    timeoutMs,
  );
  timeout.unref?.();
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, timeoutController.signal])
    : timeoutController.signal;
  try {
    const response = await fetchImpl(asset.downloadUrl, {
      headers: { "User-Agent": "Show-Maker-Quick-Tunnel" },
      redirect: "follow",
      signal,
    });
    if (!response.ok) {
      throw new QuickTunnelError(
        `GitHub returned HTTP ${response.status} while downloading cloudflared.`,
        "download-failed",
      );
    }
    const bytes = await readLimitedResponse(
      response,
      MAX_CLOUDFLARED_ASSET_BYTES,
      asset.size,
    );
    if (sha256(bytes) !== asset.sha256) {
      throw new QuickTunnelError(
        "The cloudflared download failed SHA-256 verification and was not installed.",
        "integrity-check-failed",
      );
    }
    return bytes;
  } catch (error) {
    if (error instanceof QuickTunnelError) throw error;
    if (signal.aborted) {
      throw new QuickTunnelError(
        externalSignal?.aborted
          ? "The cloudflared download was cancelled."
          : "Timed out while downloading cloudflared.",
        "download-failed",
        { cause: error },
      );
    }
    throw new QuickTunnelError(
      "Could not download the official cloudflared executable.",
      "download-failed",
      { cause: error },
    );
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Downloads the reviewed cloudflared release pinned in this module, verifies
 * its SHA-256 digest, and atomically installs it in Show Maker's cache.
 */
export async function ensureCloudflaredBinary(
  options: CloudflaredBinaryOptions = {},
): Promise<CloudflaredInstallation> {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (!fetchImpl) {
    throw new QuickTunnelError(
      "This Node.js runtime cannot download cloudflared.",
      "download-failed",
    );
  }
  const platform = options.platform ?? process.platform;
  const architecture = options.architecture ?? process.arch;
  const assetName = resolveCloudflaredAssetName(platform, architecture);
  const version = PINNED_CLOUDFLARED_VERSION;
  let asset = PINNED_CLOUDFLARED_ASSETS[assetName];
  if (options.testOnlyAsset) {
    if (!process.env.VITEST) {
      throw new QuickTunnelError(
        "The cloudflared test asset override is unavailable outside Vitest.",
        "download-failed",
      );
    }
    asset = options.testOnlyAsset;
  }
  if (!asset || asset.name !== assetName) {
    throw new QuickTunnelError(
      `No reviewed cloudflared ${version} asset is pinned for ${platform}/${architecture}.`,
      "unsupported-platform",
    );
  }
  const downloadTimeoutMs = validateDownloadTimeout(
    options.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS,
  );
  options.signal?.throwIfAborted();
  const cacheDirectory = path.resolve(
    options.cacheDirectory ?? defaultCacheDirectory(platform),
  );
  const versionDirectory = path.join(cacheDirectory, version);
  const archivePath = path.join(versionDirectory, asset.name);
  const binaryPath = path.join(
    versionDirectory,
    platform === "win32" ? "cloudflared.exe" : "cloudflared",
  );
  const configPath = path.join(versionDirectory, "quick-tunnel-config.yml");

  try {
    let assetBytes = await readRegularFile(
      archivePath,
      MAX_CLOUDFLARED_ASSET_BYTES,
    );
    if (
      !assetBytes ||
      assetBytes.byteLength !== asset.size ||
      sha256(assetBytes) !== asset.sha256
    ) {
      assetBytes = await downloadVerifiedAsset(
        fetchImpl,
        asset,
        downloadTimeoutMs,
        options.signal,
      );
      await atomicWrite(archivePath, assetBytes, 0o600);
    }

    options.signal?.throwIfAborted();
    const binaryBytes = asset.name.endsWith(".tgz")
      ? extractCloudflaredFromTarGzip(assetBytes)
      : assetBytes;
    const cachedBinary = await readRegularFile(
      binaryPath,
      MAX_EXTRACTED_BINARY_BYTES,
    );
    if (
      !cachedBinary ||
      cachedBinary.byteLength !== binaryBytes.byteLength ||
      sha256(cachedBinary) !== sha256(binaryBytes)
    ) {
      await atomicWrite(binaryPath, binaryBytes, 0o700);
    } else if (platform !== "win32") {
      await chmod(binaryPath, 0o700);
    }
    const emptyConfig = Buffer.from("{}\n", "utf8");
    const cachedConfig = await readRegularFile(configPath, 1024);
    if (!cachedConfig || !cachedConfig.equals(emptyConfig)) {
      await atomicWrite(configPath, emptyConfig, 0o600);
    }

    return {
      binaryPath,
      configPath,
      version,
      assetName: asset.name,
      assetSha256: asset.sha256,
    };
  } catch (error) {
    if (error instanceof QuickTunnelError) throw error;
    throw new QuickTunnelError(
      "The verified cloudflared executable could not be installed safely.",
      "install-failed",
      { cause: error },
    );
  }
}

/** Returns a canonical tunnel origin only for Cloudflare Quick Tunnel URLs. */
export function extractTryCloudflareUrl(output: string): string | undefined {
  const lines = output.split(/\r?\n/);
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (
      !lines[index]?.includes(
        "Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):",
      )
    ) {
      continue;
    }
    const match = lines[index + 1]?.match(
      /\bINF\s+\|\s+(https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com)\s+\|\s*$/i,
    );
    if (!match) continue;
    try {
      const parsed = new URL(match[1]!);
      const hostname = parsed.hostname.toLowerCase();
      if (
        parsed.protocol === "https:" &&
        hostname.endsWith(".trycloudflare.com") &&
        hostname !== "api.trycloudflare.com" &&
        hostname !== "www.trycloudflare.com" &&
        parsed.port === "" &&
        !parsed.username &&
        !parsed.password
      ) {
        return parsed.origin;
      }
    } catch {
      // Keep scanning explicit success pairs for a valid URL.
    }
  }
  return undefined;
}

function redactStartupOutput(output: string): string {
  return output
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/https:\/\/[^\s]+/gi, "[redacted URL]")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()
    .slice(-500);
}

async function waitForTunnelReady(
  child: ChildProcess,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let output = "";
    let publicUrl: string | undefined;
    let edgeConnected = false;
    let settled = false;

    const finish = (error?: Error, url?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      child.stdout?.off("data", onData);
      child.stderr?.off("data", onData);
      child.off("error", onError);
      child.off("exit", onExit);
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve(url!);
    };
    const onData = (chunk: Buffer | string) => {
      output = (output + String(chunk)).slice(-MAX_STARTUP_LOG_BYTES);
      publicUrl ??= extractTryCloudflareUrl(output);
      edgeConnected ||= /\bINF Registered tunnel connection\b/.test(output);
      if (publicUrl && edgeConnected) finish(undefined, publicUrl);
    };
    const onError = (error: Error) =>
      finish(
        new QuickTunnelError(
          "cloudflared could not be started.",
          "start-failed",
          { cause: error },
        ),
      );
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = redactStartupOutput(output);
      finish(
        new QuickTunnelError(
          `cloudflared exited before opening a tunnel (code ${code ?? "none"}, signal ${signal ?? "none"})${detail ? `: ${detail}` : "."}`,
          "process-exited",
        ),
      );
    };
    const onAbort = () =>
      finish(
        new QuickTunnelError(
          "Quick Tunnel startup was cancelled.",
          "start-failed",
        ),
      );
    const timeout = setTimeout(() => {
      finish(
        new QuickTunnelError(
          "Timed out while cloudflared was opening a Quick Tunnel.",
          "start-timeout",
        ),
      );
    }, timeoutMs);
    timeout.unref?.();

    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", onError);
    child.once("exit", onExit);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

async function terminateChild(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hasChildExited(child)) return;
  const waitForExit = (milliseconds: number) =>
    new Promise<boolean>((resolve) => {
      const onExit = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolve(false);
      }, milliseconds);
      timer.unref?.();
      child.once("exit", onExit);
    });

  try {
    child.kill("SIGTERM");
  } catch {
    return;
  }
  if (await waitForExit(timeoutMs)) return;
  try {
    child.kill("SIGKILL");
  } catch {
    return;
  }
  await waitForExit(Math.min(timeoutMs, 1_000));
}

export class QuickTunnelManager {
  private readonly options: Required<
    Pick<
      QuickTunnelManagerOptions,
      "startupTimeoutMs" | "shutdownTimeoutMs" | "idleTimeoutMs"
    >
  > &
    QuickTunnelManagerOptions;
  private active?: ActiveTunnel;
  private starting?: StartingTunnel;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private stopping?: Promise<void>;
  private installation?: Promise<CloudflaredInstallation>;
  private startupAbort?: AbortController;

  constructor(options: QuickTunnelManagerOptions = {}) {
    this.options = {
      ...options,
      startupTimeoutMs: validatePositiveTimeout(
        options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
        "Quick Tunnel startup timeout",
      ),
      shutdownTimeoutMs: validatePositiveTimeout(
        options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS,
        "Quick Tunnel shutdown timeout",
      ),
      idleTimeoutMs: validatePositiveTimeout(
        options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        "Quick Tunnel idle timeout",
      ),
    };
  }

  async acquire(port: number): Promise<QuickTunnelLease> {
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new QuickTunnelError(
        "Quick Tunnel local port must be an integer from 1 to 65535.",
        "invalid-port",
      );
    }
    if (this.stopping) await this.stopping;
    this.clearIdleTimer();

    let tunnel = this.active;
    if (tunnel && hasChildExited(tunnel.child)) {
      this.active = undefined;
      tunnel = undefined;
    }
    if (tunnel && tunnel.port !== port) {
      throw new QuickTunnelError(
        `A Quick Tunnel is already serving local port ${tunnel.port}.`,
        "port-conflict",
      );
    }

    if (!tunnel) tunnel = await this.getOrStart(port);
    tunnel.leaseCount += 1;
    let released = false;
    return {
      publicUrl: tunnel.publicUrl,
      release: async () => {
        if (released) return;
        released = true;
        await this.releaseTunnel(tunnel!);
      },
    };
  }

  async stop(): Promise<void> {
    if (this.stopping) return await this.stopping;
    this.clearIdleTimer();
    this.startupAbort?.abort();
    const operation = (async () => {
      let tunnel = this.active;
      if (!tunnel && this.starting) {
        try {
          tunnel = await this.starting.promise;
        } catch {
          return;
        }
      }
      if (tunnel) await this.stopTunnel(tunnel);
    })();
    this.stopping = operation;
    try {
      await operation;
    } finally {
      if (this.stopping === operation) this.stopping = undefined;
    }
  }

  private async getOrStart(port: number): Promise<ActiveTunnel> {
    if (this.starting) {
      if (this.starting.port !== port) {
        throw new QuickTunnelError(
          `A Quick Tunnel is already starting for local port ${this.starting.port}.`,
          "port-conflict",
        );
      }
      return await this.starting.promise;
    }

    const startupAbort = new AbortController();
    this.startupAbort = startupAbort;
    const signal = this.options.signal
      ? AbortSignal.any([this.options.signal, startupAbort.signal])
      : startupAbort.signal;
    const promise = (async () => {
      const tunnel = await this.startTunnel(port, signal);
      this.active = tunnel;
      return tunnel;
    })();
    this.starting = { port, promise };
    try {
      return await promise;
    } finally {
      if (this.starting?.promise === promise) this.starting = undefined;
      if (this.startupAbort === startupAbort) this.startupAbort = undefined;
    }
  }

  private async startTunnel(port: number, signal: AbortSignal): Promise<ActiveTunnel> {
    this.installation ??= (
      this.options.ensureBinary
        ? this.options.ensureBinary(signal)
        : ensureCloudflaredBinary({ ...this.options, signal })
    ).catch((error) => {
      this.installation = undefined;
      throw error;
    });
    const installation = await this.installation;
    if (signal.aborted) {
      throw new QuickTunnelError(
        "Quick Tunnel startup was cancelled.",
        "start-failed",
      );
    }
    const spawnImpl: SpawnCloudflared =
      this.options.spawnImpl ??
      ((executable, args, spawnOptions) =>
        spawnProcess(executable, [...args], spawnOptions));
    let child: ChildProcess;
    try {
      child = spawnImpl(
        installation.binaryPath,
        [
          "tunnel",
          "--config",
          installation.configPath,
          "--url",
          `http://127.0.0.1:${port}`,
          "--protocol",
          "http2",
          "--edge-ip-version",
          "4",
          "--no-autoupdate",
        ],
        {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
          shell: false,
        },
      );
    } catch (error) {
      throw new QuickTunnelError(
        "cloudflared could not be started.",
        "start-failed",
        { cause: error },
      );
    }

    try {
      const publicUrl = await waitForTunnelReady(
        child,
        this.options.startupTimeoutMs,
        signal,
      );
      if (hasChildExited(child)) {
        throw new QuickTunnelError(
          "cloudflared exited immediately after opening the Quick Tunnel.",
          "process-exited",
        );
      }
      const tunnel: ActiveTunnel = {
        port,
        publicUrl,
        child,
        leaseCount: 0,
      };
      // Keep both pipes drained for the lifetime of this otherwise long-lived
      // child, and prevent a late ChildProcess error from becoming unhandled.
      child.stdout?.resume();
      child.stderr?.resume();
      const onRuntimeError = () => {
        if (this.active === tunnel) {
          this.clearIdleTimer();
          this.active = undefined;
        }
      };
      child.on("error", onRuntimeError);
      child.once("exit", () => {
        child.off("error", onRuntimeError);
        if (this.active === tunnel) {
          this.clearIdleTimer();
          this.active = undefined;
        }
      });
      return tunnel;
    } catch (error) {
      await terminateChild(child, this.options.shutdownTimeoutMs);
      if (error instanceof QuickTunnelError) throw error;
      throw new QuickTunnelError(
        `cloudflared failed while opening the Quick Tunnel: ${errorMessage(error)}`,
        "start-failed",
        { cause: error },
      );
    }
  }

  private async releaseTunnel(tunnel: ActiveTunnel): Promise<void> {
    tunnel.leaseCount = Math.max(0, tunnel.leaseCount - 1);
    if (this.active !== tunnel || tunnel.leaseCount !== 0) return;
    this.clearIdleTimer();
    if (this.options.idleTimeoutMs === 0) {
      await this.stop();
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.active === tunnel && tunnel.leaseCount === 0) {
        void this.stop();
      }
    }, this.options.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private async stopTunnel(tunnel: ActiveTunnel): Promise<void> {
    if (this.active === tunnel) this.active = undefined;
    await terminateChild(tunnel.child, this.options.shutdownTimeoutMs);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
}

export function createQuickTunnelManager(
  options: QuickTunnelManagerOptions = {},
): QuickTunnelManager {
  return new QuickTunnelManager(options);
}
