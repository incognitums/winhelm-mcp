import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConfigManager } from "../../src/config/config-manager.js";
import { registerAllTools } from "../../src/tools/index.js";
import { getRunManager, resetRunManager, RunOwnershipError } from "../../src/engine/run-manager.js";
import { compactBuildLogs } from "../../src/engine/task-manager.js";
import { buildToolPolicyForPreset } from "../../src/permissions/presets.js";
import { buildRuntimeStatusSnapshot } from "../../src/status/runtime-status.js";
import { ALL_V14_TOOL_NAMES } from "../../src/tools/registry.js";

function createFakeNative(exitCode = 0) {
  let resolveWait!: (res: { status: "exited"; exitCode: number }) => void;
  const waitPromise = new Promise<{ status: "exited"; exitCode: number }>((resolve) => {
    resolveWait = resolve;
  });
  return {
    native: {
      pid: () => 4242,
      waitAsync: () => waitPromise,
      streamState: () => ({ totalBytes: 0, truncated: false, sha256: null }),
      streamCapture: () => Buffer.alloc(0),
      peakRss: () => 1024,
      terminate: () => resolveWait({ status: "exited", exitCode: 1 }),
      close: () => {},
    } as any,
    finish: () => resolveWait({ status: "exited", exitCode }),
  };
}

describe("Work Order AA — winhelm-mcp v1.4.10 features", () => {
  let tempRoot: string | null = null;

  afterEach(async () => {
    resetRunManager();
    ConfigManager.resetInstance();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
      tempRoot = null;
    }
  });

  it("AA1: wait_token allows command_wait across session reconnect and rejects missing/wrong tokens", async () => {
    const manager = getRunManager();
    const fake = createFakeNative(0);
    const run = manager.registerLaunch({
      sessionId: "session-a",
      command: "cargo test",
      native: fake.native,
    });

    const waitToken = manager.getWaitToken(run.run_id);
    assert.ok(waitToken && waitToken.length >= 32, "wait_token must be >= 32 chars");

    // Original session works without token
    const sameSession = manager.requireOwnedRun(run.run_id, "session-a");
    assert.strictEqual(sameSession.run_id, run.run_id);

    // Different session without token is denied
    assert.throws(
      () => manager.requireOwnedRun(run.run_id, "session-b"),
      RunOwnershipError
    );

    // Different session with wrong token is denied
    assert.throws(
      () => manager.requireOwnedRun(run.run_id, "session-b", undefined, "deadbeef".repeat(6)),
      RunOwnershipError
    );

    // Different session with valid wait_token is allowed
    const resumed = manager.requireOwnedRun(run.run_id, "session-b", undefined, waitToken);
    assert.strictEqual(resumed.run_id, run.run_id);

    fake.finish();
    await run.settlement;
  });

  it("AA2: compactBuildLogs collapses repetitive Cargo/Gradle progress lines while keeping errors and last 20 lines", () => {
    const lines: string[] = [
      "Starting build",
      "> Task :app:preBuild UP-TO-DATE",
      "> Task :app:compileKotlin",
      "Compiling serde v1.0.210",
      "Compiling tokio v1.41.0",
      "error: cannot find value `foo` in this scope",
      "Downloading futures v0.3.31",
      "Compiling hyper v1.5.0",
      ...Array.from({ length: 20 }, (_, i) => `tail line ${i + 1}`),
    ];

    const compacted = compactBuildLogs(lines);
    const joined = compacted.join("\n");

    assert.ok(joined.includes("Starting build"));
    assert.ok(joined.includes("error: cannot find value `foo` in this scope"));
    assert.ok(joined.includes("collapsed"), "should include collapse summary marker");
    assert.ok(!joined.includes("Compiling serde v1.0.210"));
    assert.ok(!joined.includes("> Task :app:compileKotlin"));
    assert.ok(joined.includes("tail line 1"));
    assert.ok(joined.includes("tail line 20"));
  });

  it("AA3: terminal_run with allow_nonzero_exit=true returns structured JSON without isError", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "winhelm-v1410-term-"));
    const configFile = path.join(tempRoot, "winhelm.config.json");
    await fs.writeFile(
      configFile,
      JSON.stringify({
        schemaVersion: 2,
        profilePreset: "power",
        folders: [{ path: tempRoot, permission: "readwrite" }],
        terminal: { mode: "full" },
        toolPolicy: buildToolPolicyForPreset("power"),
      }),
      "utf8"
    );
    const manager = ConfigManager.resetInstance(configFile);
    await manager.init(configFile);

    const server = new McpServer({ name: "v1410-test", version: "1.4.10" });
    registerAllTools(server);
    const tools = (server as any)._registeredTools;

    const res = await tools.terminal_run.handler(
      { command: "Write-Output 'hello'; exit 1", allow_nonzero_exit: true },
      {}
    );
    assert.strictEqual(res.isError, false);
    const payload = JSON.parse(res.content[0].text);
    assert.strictEqual(payload.exitCode, 1);
    assert.ok(payload.stdout.includes("hello"));
    assert.strictEqual(typeof payload.durationMs, "number");
  });

  it("AA4: buildToolPolicyForPreset('power') covers all 58 tools with unmappedToolCount === 0", async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "winhelm-v1410-pol-"));
    const configFile = path.join(tempRoot, "winhelm.config.json");
    const powerPolicy = buildToolPolicyForPreset("power");
    assert.strictEqual(powerPolicy.archive_list, "auto");
    assert.strictEqual(powerPolicy.git_log_structured, "auto");

    await fs.writeFile(
      configFile,
      JSON.stringify({
        schemaVersion: 2,
        profilePreset: "power",
        folders: [{ path: tempRoot, permission: "readwrite" }],
        terminal: { mode: "full" },
        toolPolicy: powerPolicy,
      }),
      "utf8"
    );
    const manager = ConfigManager.resetInstance(configFile);
    await manager.init(configFile);

    const snapshot = buildRuntimeStatusSnapshot(manager);
    const gov = snapshot.toolGovernance as any;
    assert.strictEqual(snapshot.canonicalRegisteredToolCount, ALL_V14_TOOL_NAMES.length);
    assert.strictEqual(snapshot.canonicalRegisteredToolCount, 58);
    assert.deepStrictEqual(snapshot.missing_policy_tools, []);
    assert.strictEqual(gov.unmappedToolCount, 0);
    assert.deepStrictEqual(gov.unmappedTools, []);
  });
});
