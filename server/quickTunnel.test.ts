import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { gzipSync } from "node:zlib";
import type { ChildProcess } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createQuickTunnelManager,
  ensureCloudflaredBinary,
  extractTryCloudflareUrl,
  QuickTunnelError,
  PINNED_CLOUDFLARED_VERSION,
  resolveCloudflaredAssetName,
  type CloudflaredInstallation,
} from "./quickTunnel";
import { createHash } from "node:crypto";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

const sha256 = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), "show-maker-tunnel-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function testAsset(assetName: string, contents: Uint8Array, digest = sha256(contents)) {
  return {
    name: assetName,
    downloadUrl: `https://github.com/cloudflare/cloudflared/releases/download/${PINNED_CLOUDFLARED_VERSION}/${assetName}`,
    sha256: digest,
    size: contents.byteLength,
  };
}

function assetFetch(contents: Uint8Array) {
  const mock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) => {
    return new Response(contents, {
      headers: { "content-length": String(contents.byteLength) },
    });
  });
  return mock as typeof mock & typeof fetch;
}

function makeTarGzip(fileName: string, contents: Uint8Array): Buffer {
  const header = Buffer.alloc(512);
  header.write(fileName, 0, 100, "utf8");
  header.write("0000700\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${contents.byteLength.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write("00000000000\0", 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header.write("0", 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  const padding = Buffer.alloc(Math.ceil(contents.byteLength / 512) * 512 - contents.byteLength);
  return gzipSync(Buffer.concat([header, contents, padding, Buffer.alloc(1024)]));
}

const installation: CloudflaredInstallation = {
  binaryPath: "/verified/cache/cloudflared",
  configPath: "/verified/cache/quick-tunnel-config.yml",
  version: "2026.8.2",
  assetName: "cloudflared-linux-amd64",
  assetSha256: "a".repeat(64),
};

const quickTunnelBanner = (hostname: string) =>
  `2026-08-28T01:41:10Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |\n2026-08-28T01:41:10Z INF |  https://${hostname}.trycloudflare.com  |\n`;
const quickTunnelSuccess = (hostname: string) =>
  `${quickTunnelBanner(hostname)}2026-08-28T01:41:13Z INF Registered tunnel connection connIndex=0 location=dfw06 protocol=http2\n`;

class FakeCloudflared extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly signals: Array<NodeJS.Signals | number | undefined> = [];

  kill(signal?: NodeJS.Signals | number): boolean {
    this.signals.push(signal);
    if (this.exitCode === null) {
      this.exitCode = 0;
      queueMicrotask(() => this.emit("exit", 0, signal ?? null));
    }
    return true;
  }

  exit(code: number | null = 1, signal: NodeJS.Signals | null = null): void {
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  asChildProcess(): ChildProcess {
    return this as unknown as ChildProcess;
  }
}

describe("official cloudflared installation", () => {
  it.each([
    ["darwin", "arm64", "cloudflared-darwin-arm64.tgz"],
    ["darwin", "x64", "cloudflared-darwin-amd64.tgz"],
    ["linux", "arm64", "cloudflared-linux-arm64"],
    ["linux", "x64", "cloudflared-linux-amd64"],
    ["win32", "x64", "cloudflared-windows-amd64.exe"],
  ] as const)("maps %s/%s to the official asset", (platform, architecture, asset) => {
    expect(resolveCloudflaredAssetName(platform, architecture)).toBe(asset);
  });

  it("rejects unsupported builds before making a network request", async () => {
    await expect(
      ensureCloudflaredBinary({
        platform: "win32",
        architecture: "arm64",
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "unsupported-platform" });
  });

  it("downloads, verifies, atomically caches, and reuses a Linux executable", async () => {
    const cacheDirectory = await makeTemporaryDirectory();
    const executable = Buffer.from("an authentic cloudflared executable");
    const assetName = "cloudflared-linux-amd64";
    const fetchImpl = assetFetch(executable);
    const testOnlyAsset = testAsset(assetName, executable);

    const first = await ensureCloudflaredBinary({
      platform: "linux",
      architecture: "x64",
      cacheDirectory,
      fetchImpl,
      testOnlyAsset,
    });
    const second = await ensureCloudflaredBinary({
      platform: "linux",
      architecture: "x64",
      cacheDirectory,
      fetchImpl,
      testOnlyAsset,
    });

    expect(await readFile(first.binaryPath)).toEqual(executable);
    expect(await readFile(first.configPath, "utf8")).toBe("{}\n");
    expect(first).toEqual(second);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(String(fetchImpl.mock.calls[0]?.[0])).not.toContain("api.github.com");
    expect((await stat(first.binaryPath)).mode & 0o777).toBe(0o700);
  });

  it("extracts only the executable from the verified official macOS archive", async () => {
    const cacheDirectory = await makeTemporaryDirectory();
    const executable = Buffer.from("darwin cloudflared executable");
    const assetName = "cloudflared-darwin-arm64.tgz";
    const archive = makeTarGzip("cloudflared", executable);

    const result = await ensureCloudflaredBinary({
      platform: "darwin",
      architecture: "arm64",
      cacheDirectory,
      fetchImpl: assetFetch(archive),
      testOnlyAsset: testAsset(assetName, archive),
    });

    expect(path.basename(result.binaryPath)).toBe("cloudflared");
    expect(await readFile(result.binaryPath)).toEqual(executable);
  });

  it("refuses a digest mismatch without installing an executable", async () => {
    const cacheDirectory = await makeTemporaryDirectory();
    const executable = Buffer.from("tampered download");
    const assetName = "cloudflared-linux-amd64";

    await expect(
      ensureCloudflaredBinary({
        platform: "linux",
        architecture: "x64",
        cacheDirectory,
        fetchImpl: assetFetch(executable),
        testOnlyAsset: testAsset(assetName, executable, "0".repeat(64)),
      }),
    ).rejects.toMatchObject({ code: "integrity-check-failed" });

    await expect(
      readFile(path.join(cacheDirectory, "2026.8.2", "cloudflared")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("redownloads rather than executing a corrupted cache entry", async () => {
    const cacheDirectory = await makeTemporaryDirectory();
    const executable = Buffer.from("authentic executable");
    const assetName = "cloudflared-linux-amd64";
    const fetchImpl = assetFetch(executable);
    const testOnlyAsset = testAsset(assetName, executable);
    const first = await ensureCloudflaredBinary({
      platform: "linux",
      architecture: "x64",
      cacheDirectory,
      fetchImpl,
      testOnlyAsset,
    });
    await writeFile(
      path.join(cacheDirectory, "2026.8.2", assetName),
      "corrupted cache",
    );
    await writeFile(first.binaryPath, "corrupted executable");

    await ensureCloudflaredBinary({
      platform: "linux",
      architecture: "x64",
      cacheDirectory,
      fetchImpl,
      testOnlyAsset,
    });

    expect(await readFile(first.binaryPath)).toEqual(executable);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("bounds a stalled asset download", async () => {
    const fetchImpl = vi.fn((_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      }),
    ) as unknown as typeof fetch;
    const executable = Buffer.from("executable");
    await expect(
      ensureCloudflaredBinary({
        platform: "linux",
        architecture: "x64",
        cacheDirectory: await makeTemporaryDirectory(),
        fetchImpl,
        downloadTimeoutMs: 5,
        testOnlyAsset: testAsset("cloudflared-linux-amd64", executable),
      }),
    ).rejects.toMatchObject({ code: "download-failed" });
  });

  it("does not read an oversized cache file before replacing it", async () => {
    const cacheDirectory = await makeTemporaryDirectory();
    const versionDirectory = path.join(cacheDirectory, PINNED_CLOUDFLARED_VERSION);
    await mkdir(versionDirectory, { recursive: true });
    await writeFile(path.join(versionDirectory, "cloudflared-linux-amd64"), "x");
    await truncate(path.join(versionDirectory, "cloudflared-linux-amd64"), 81 * 1024 * 1024);
    const executable = Buffer.from("verified replacement");
    const fetchImpl = assetFetch(executable);

    const result = await ensureCloudflaredBinary({
      platform: "linux",
      architecture: "x64",
      cacheDirectory,
      fetchImpl,
      testOnlyAsset: testAsset("cloudflared-linux-amd64", executable),
    });

    expect(await readFile(result.binaryPath)).toEqual(executable);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe("Quick Tunnel URL parsing", () => {
  it("extracts only the URL paired with cloudflared's explicit success line", () => {
    expect(
      extractTryCloudflareUrl(quickTunnelSuccess("quiet-orbit-42")),
    ).toBe("https://quiet-orbit-42.trycloudflare.com");
    expect(extractTryCloudflareUrl("http://quiet-orbit.trycloudflare.com")).toBeUndefined();
    expect(extractTryCloudflareUrl("ERR request failed at https://quiet-orbit-42.trycloudflare.com")).toBeUndefined();
    expect(extractTryCloudflareUrl("https://trycloudflare.com.evil.example")).toBeUndefined();
    expect(extractTryCloudflareUrl("https://evil.example/trycloudflare.com")).toBeUndefined();
    expect(extractTryCloudflareUrl(quickTunnelSuccess("api"))).toBeUndefined();
  });
});

describe("Quick Tunnel lifecycle", () => {
  it("shares concurrent startup and keeps the process until every lease is released", async () => {
    const child = new FakeCloudflared();
    const ensureBinary = vi.fn(async () => installation);
    const spawnImpl = vi.fn(() => child.asChildProcess());
    const manager = createQuickTunnelManager({
      ensureBinary,
      spawnImpl,
      idleTimeoutMs: 0,
      shutdownTimeoutMs: 50,
    });

    const firstPromise = manager.acquire(1420);
    const secondPromise = manager.acquire(1420);
    await vi.waitFor(() => expect(spawnImpl).toHaveBeenCalledOnce());
    child.stderr.write(quickTunnelSuccess("shared-batch"));
    const [first, second] = await Promise.all([firstPromise, secondPromise]);

    expect(first.publicUrl).toBe("https://shared-batch.trycloudflare.com");
    expect(second.publicUrl).toBe(first.publicUrl);
    expect(ensureBinary).toHaveBeenCalledOnce();
    expect(spawnImpl).toHaveBeenCalledWith(
      installation.binaryPath,
      [
        "tunnel",
        "--config",
        installation.configPath,
        "--url",
        "http://127.0.0.1:1420",
        "--protocol",
        "http2",
        "--edge-ip-version",
        "4",
        "--no-autoupdate",
      ],
      expect.objectContaining({ shell: false, windowsHide: true }),
    );

    await first.release();
    expect(child.signals).toEqual([]);
    await second.release();
    expect(child.signals).toEqual(["SIGTERM"]);
    await second.release();
    expect(child.signals).toEqual(["SIGTERM"]);
  });

  it("waits for an active edge connection after cloudflared prints the hostname", async () => {
    const child = new FakeCloudflared();
    const manager = createQuickTunnelManager({
      ensureBinary: async () => installation,
      spawnImpl: () => child.asChildProcess(),
      shutdownTimeoutMs: 50,
    });
    let acquired = false;
    const acquisition = manager.acquire(1420).then((lease) => {
      acquired = true;
      return lease;
    });
    child.stderr.write(quickTunnelBanner("wait-for-edge"));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(acquired).toBe(false);

    child.stderr.write(
      "2026-08-28T01:41:13Z INF Registered tunnel connection connIndex=0 location=dfw06 protocol=http2\n",
    );
    const lease = await acquisition;
    expect(lease.publicUrl).toBe("https://wait-for-edge.trycloudflare.com");
    await manager.stop();
  });

  it("rejects a different port while startup is already in progress", async () => {
    const child = new FakeCloudflared();
    const manager = createQuickTunnelManager({
      ensureBinary: async () => installation,
      spawnImpl: () => child.asChildProcess(),
      shutdownTimeoutMs: 50,
    });
    const first = manager.acquire(1420);
    await expect(manager.acquire(1421)).rejects.toMatchObject({ code: "port-conflict" });
    child.stderr.write(quickTunnelSuccess("one-port"));
    const lease = await first;
    await manager.stop();
    await lease.release();
  });

  it("rejects when cloudflared exits before reporting a URL", async () => {
    const child = new FakeCloudflared();
    const spawnImpl = vi.fn(() => child.asChildProcess());
    const manager = createQuickTunnelManager({
      ensureBinary: async () => installation,
      spawnImpl,
      shutdownTimeoutMs: 50,
    });
    const acquisition = manager.acquire(1420);
    await vi.waitFor(() => expect(spawnImpl).toHaveBeenCalledOnce());
    child.stderr.write("failed to establish connection\n");
    child.exit(1);
    await expect(acquisition).rejects.toMatchObject({ code: "process-exited" });
  });

  it("does not accept a trycloudflare URL printed in failure output", async () => {
    const child = new FakeCloudflared();
    const spawnImpl = vi.fn(() => child.asChildProcess());
    const manager = createQuickTunnelManager({
      ensureBinary: async () => installation,
      spawnImpl,
      shutdownTimeoutMs: 50,
    });
    const acquisition = manager.acquire(1420);
    await vi.waitFor(() => expect(spawnImpl).toHaveBeenCalledOnce());
    child.stderr.write("ERR connection failed for https://failure-host.trycloudflare.com\n");
    child.exit(1);
    await expect(acquisition).rejects.toMatchObject({ code: "process-exited" });
  });

  it("times out and terminates a child that never reports a URL", async () => {
    const child = new FakeCloudflared();
    const manager = createQuickTunnelManager({
      ensureBinary: async () => installation,
      spawnImpl: () => child.asChildProcess(),
      startupTimeoutMs: 5,
      shutdownTimeoutMs: 50,
    });

    await expect(manager.acquire(1420)).rejects.toMatchObject({ code: "start-timeout" });
    expect(child.signals).toEqual(["SIGTERM"]);
  });

  it("treats a non-null child signalCode as already exited", async () => {
    const child = new FakeCloudflared();
    const spawnImpl = vi.fn(() => child.asChildProcess());
    const manager = createQuickTunnelManager({
      ensureBinary: async () => installation,
      spawnImpl,
      shutdownTimeoutMs: 50,
    });
    const acquisition = manager.acquire(1420);
    await vi.waitFor(() => expect(spawnImpl).toHaveBeenCalledOnce());
    child.signalCode = "SIGKILL";
    child.stderr.write(quickTunnelSuccess("signal-exited"));
    await expect(acquisition).rejects.toMatchObject({ code: "process-exited" });
    expect(child.signals).toEqual([]);
  });

  it("stop aborts an in-progress binary download/start", async () => {
    let abortObserved = false;
    const ensureBinary = vi.fn((signal?: AbortSignal) =>
      new Promise<CloudflaredInstallation>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          abortObserved = true;
          reject(new Error("cancelled"));
        }, { once: true });
      }),
    );
    const manager = createQuickTunnelManager({ ensureBinary });
    const acquisition = manager.acquire(1420);
    await vi.waitFor(() => expect(ensureBinary).toHaveBeenCalledOnce());

    await manager.stop();

    expect(abortObserved).toBe(true);
    await expect(acquisition).rejects.toThrow("cancelled");
  });

  it("validates local ports before installing or spawning cloudflared", async () => {
    const ensureBinary = vi.fn(async () => installation);
    const manager = createQuickTunnelManager({ ensureBinary });
    const errors = await Promise.all(
      [0, 65_536, 1.5, Number.NaN].map(async (port) => {
        try {
          await manager.acquire(port);
        } catch (error) {
          return error;
        }
      }),
    );
    for (const error of errors) {
      expect(error).toBeInstanceOf(QuickTunnelError);
      expect(error).toMatchObject({ code: "invalid-port" });
    }
    expect(ensureBinary).not.toHaveBeenCalled();
  });
});
