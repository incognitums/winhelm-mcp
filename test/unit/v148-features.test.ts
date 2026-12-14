import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ConfigManager } from "../../src/config/config-manager.js";
import { taskManager } from "../../src/engine/task-manager.js";
import { createZip, listArchiveEntries } from "../../src/engine/filesystem.js";
import {
  readGitStatusStructured,
  readGitLogStructured,
} from "../../src/engine/git-structured.js";
import { registerAllTools } from "../../src/tools/index.js";
import { ALL_V14_TOOL_NAMES } from "../../src/tools/registry.js";
import { buildToolPolicyForPreset } from "../../src/permissions/presets.js";
import { execFileSync } from "node:child_process";

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "core.quotepath=false", "-C", cwd, ...args], {
    encoding: "utf8",
  });
}

describe("v1.4.8 Features (wait_ms, archive_list, head_sha & git_log_structured)", () => {
  let tempRoot = "";

  before(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "winhelm-v148-"));
    const configFile = path.join(tempRoot, "winhelm.config.json");
    await fs.writeFile(
      configFile,
      JSON.stringify(
        {
          schemaVersion: 2,
          profilePreset: "power",
          folders: [{ path: tempRoot, permission: "readwrite" }],
          terminal: { mode: "full" },
          toolPolicy: buildToolPolicyForPreset("power"),
          approval: { mode: "trusted" },
        },
        null,
        2
      ),
      "utf8"
    );
    const manager = ConfigManager.resetInstance(configFile);
    await manager.init(configFile);
  });

  after(async () => {
    taskManager.killAll();
    ConfigManager.resetInstance();
    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("registers 58 canonical tools including archive_list and git_log_structured", () => {
    assert.strictEqual(ALL_V14_TOOL_NAMES.length, 58);
    assert.ok(ALL_V14_TOOL_NAMES.includes("archive_list"));
    assert.ok(ALL_V14_TOOL_NAMES.includes("git_log_structured"));

    const server = new McpServer({ name: "v148-test", version: "1.4.8" });
    registerAllTools(server);
    const registered = (server as unknown as { _registeredTools: Record<string, any> })
      ._registeredTools;
    assert.strictEqual(Object.keys(registered).length, 58);
    assert.ok(registered.archive_list);
    assert.ok(registered.git_log_structured);
  });

  it("terminal_task_logs wait_ms waits until task completes before timeout", async () => {
    const server = new McpServer({ name: "v148-task-complete", version: "1.4.8" });
    registerAllTools(server);
    const tools = (server as unknown as { _registeredTools: Record<string, any> })._registeredTools;

    const summary = taskManager.startTask(
      'Start-Sleep -Milliseconds 350; Write-Output "done-before-deadline"',
      tempRoot
    );

    const start = Date.now();
    const res = await tools.terminal_task_logs.handler(
      { task_id: summary.id, tail_lines: 50, wait_ms: 5000 },
      {}
    );
    const elapsed = Date.now() - start;

    assert.notStrictEqual(res.isError, true);
    const text = res.content[0].text as string;
    assert.ok(text.includes("Status: completed"), `expected completed status, got: ${text}`);
    assert.ok(text.includes("done-before-deadline"), `expected output in logs, got: ${text}`);
    assert.ok(elapsed < 4500, `expected early return on completion, took ${elapsed}ms`);
  });

  it("terminal_task_logs wait_ms returns running without killing process on timeout", async () => {
    const server = new McpServer({ name: "v148-task-timeout", version: "1.4.8" });
    registerAllTools(server);
    const tools = (server as unknown as { _registeredTools: Record<string, any> })._registeredTools;

    const summary = taskManager.startTask(
      'Write-Output "still-alive"; Start-Sleep -Seconds 10; Write-Output "finished-later"',
      tempRoot
    );

    try {
      const res = await tools.terminal_task_logs.handler(
        { task_id: summary.id, tail_lines: 50, wait_ms: 400 },
        {}
      );
      assert.notStrictEqual(res.isError, true);
      const text = res.content[0].text as string;
      assert.ok(text.includes("Status: running"), `expected running status, got: ${text}`);
      assert.ok(summary.pid && taskManager.ownsRunningPid(summary.pid), "task process must remain alive");
    } finally {
      taskManager.killTask(summary.id);
    }
  });

  it("archive_list inspects entries with filter, max_entries, and enforces read path boundaries", async () => {
    const srcDir = path.join(tempRoot, "archive-src");
    await fs.mkdir(path.join(srcDir, "lib", "arm64-v8a"), { recursive: true });
    await fs.mkdir(path.join(srcDir, "assets"), { recursive: true });
    await fs.writeFile(path.join(srcDir, "lib", "arm64-v8a", "libp2ptalk.so"), "ELF-binary-stub", "utf8");
    await fs.writeFile(path.join(srcDir, "lib", "arm64-v8a", "libother.so"), "ELF-other-stub", "utf8");
    await fs.writeFile(path.join(srcDir, "assets", "config.json"), '{"v":1}', "utf8");

    const zipPath = path.join(tempRoot, "sample.apk");
    await createZip(srcDir, zipPath);

    const allRes = await listArchiveEntries(zipPath);
    assert.strictEqual(allRes.totalEntries, 3);
    assert.strictEqual(allRes.matchedEntries, 3);
    assert.strictEqual(allRes.returnedEntries, 3);
    assert.strictEqual(allRes.truncated, false);
    const soEntry = allRes.entries.find((e) => e.name.endsWith("libp2ptalk.so"));
    assert.ok(soEntry);
    assert.strictEqual(soEntry.uncompressedBytes, Buffer.byteLength("ELF-binary-stub"));
    assert.strictEqual(soEntry.isDirectory, false);
    assert.match(soEntry.crc32, /^[0-9a-f]{8}$/);

    const filtered = await listArchiveEntries(zipPath, { filter: ".SO", maxEntries: 1 });
    assert.strictEqual(filtered.totalEntries, 3);
    assert.strictEqual(filtered.matchedEntries, 2);
    assert.strictEqual(filtered.returnedEntries, 1);
    assert.strictEqual(filtered.truncated, true);
    assert.ok(filtered.entries[0].name.toLowerCase().endsWith(".so"));

    // Outside allowed folder must fail closed
    await assert.rejects(
      () => listArchiveEntries("C:\\Windows\\System32\\drivers\\etc\\hosts"),
      /outside configured schema-v2 folders|not in an allowed|not approved|not permitted/i
    );
  });

  it("git_status_structured includes head_sha and git_log_structured parses commits safely", async () => {
    const repoDir = path.join(tempRoot, "sample-repo");
    await fs.mkdir(repoDir, { recursive: true });
    runGitSync(repoDir, ["init", "-b", "main"]);
    runGitSync(repoDir, ["config", "user.email", "dev@example.invalid"]);
    runGitSync(repoDir, ["config", "user.name", "Dev Tester"]);

    await fs.writeFile(path.join(repoDir, "file1.txt"), "hello\n", "utf8");
    runGitSync(repoDir, ["add", "."]);
    runGitSync(repoDir, ["commit", "-m", "feat: first commit with | pipes & spaces"]);

    await fs.writeFile(path.join(repoDir, "file2.txt"), "world\n", "utf8");
    runGitSync(repoDir, ["add", "."]);
    runGitSync(repoDir, ["commit", "-m", "fix: second commit"]);

    const status = await readGitStatusStructured(repoDir);
    assert.ok(status.head_sha && status.head_sha.length >= 7);
    assert.strictEqual(status.branch, "main");
    assert.strictEqual(status.clean, true);

    const logOne = await readGitLogStructured(repoDir, 1);
    assert.strictEqual(logOne.ref, "HEAD");
    assert.strictEqual(logOne.head_sha, status.head_sha);
    assert.strictEqual(logOne.commits.length, 1);
    assert.strictEqual(logOne.commits[0].subject, "fix: second commit");
    assert.strictEqual(logOne.commits[0].author_name, "Dev Tester");
    assert.strictEqual(logOne.commits[0].short_sha, status.head_sha);
    assert.ok(logOne.commits[0].sha.startsWith(logOne.commits[0].short_sha));
    assert.ok(logOne.commits[0].authored_at.includes("T"));

    const logAll = await readGitLogStructured(repoDir, 10, "main");
    assert.strictEqual(logAll.commits.length, 2);
    assert.strictEqual(logAll.commits[1].subject, "feat: first commit with | pipes & spaces");
  });
});
