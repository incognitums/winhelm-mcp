import { spawn, execSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ConfigManager } from "../config/config-manager.js";
import { logger } from "../utils/logger.js";
import { getPowerShellExecutable } from "./powershell-runner.js";
import { getCleanChildEnv } from "../utils/child-env.js";

export interface BackgroundTask {
  id: string;
  command: string;
  cwd: string;
  pid: number | undefined;
  startTime: string;
  endTime?: string;
  status: "running" | "completed" | "failed" | "killed";
  exitCode?: number | null;
  outputBuffer: string[];
  process?: ChildProcess;
}

export interface TaskSummary {
  id: string;
  command: string;
  cwd: string;
  pid: number | undefined;
  startTime: string;
  endTime?: string;
  status: BackgroundTask["status"];
  exitCode?: number | null;
  outputLinesCount: number;
}

const IMPORTANT_LOG_LINE_RE =
  /\b(error|warning|failed|panic|exception|fatal|unresolved|cannot find|traceback|syntaxerror|typeerror)\b|error:|warning:/i;
const REPETITIVE_PROGRESS_LINE_RE =
  /^(?:>\s*Task\s+:|\s*(?:Compiling|Downloading|Downloaded|Checking|Documenting|Fresh|Locking|Updating|Fetching)\s+|\s*\[=*>?\s*\]|\s*\d{1,3}%)/;

/**
 * Collapse repetitive Cargo/Gradle build progress lines while preserving
 * errors, warnings, failures, panics, exceptions, and the last 20 lines.
 */
export function compactBuildLogs(lines: string[]): string[] {
  if (lines.length <= 20) return lines;
  const tailStart = Math.max(0, lines.length - 20);
  const head = lines.slice(0, tailStart);
  const tail = lines.slice(tailStart);

  const out: string[] = [];
  let collapsed = 0;

  const flush = () => {
    if (collapsed > 0) {
      out.push(`... [collapsed ${collapsed} repetitive build progress lines]`);
      collapsed = 0;
    }
  };

  for (let i = 0; i < head.length; i++) {
    const line = head[i];
    if (IMPORTANT_LOG_LINE_RE.test(line)) {
      flush();
      out.push(line);
      continue;
    }
    if (REPETITIVE_PROGRESS_LINE_RE.test(line)) {
      collapsed += 1;
      continue;
    }
    // Also collapse consecutive identical lines
    if (i > 0 && line === head[i - 1] && line.trim().length > 0) {
      collapsed += 1;
      continue;
    }
    flush();
    out.push(line);
  }
  flush();

  return [...out, ...tail];
}

export class TaskManager {
  private static instance: TaskManager | null = null;
  private tasks = new Map<string, BackgroundTask>();
  private readonly maxBufferLines = 1000;
  private readonly maxRetainedTasks = 50;

  private constructor() {}

  public static getInstance(): TaskManager {
    if (!TaskManager.instance) {
      TaskManager.instance = new TaskManager();
    }
    return TaskManager.instance;
  }

  /**
   * Start a command as a long-running background task
   */
  public startTask(command: string, cwd = process.cwd(), options: { env?: Record<string, string> } = {}): TaskSummary {
    const configManager = ConfigManager.getInstance();

    // 1. Security Check
    const check = configManager.isCommandAllowed(command);
    if (!check.allowed) {
      const reason = check.reason || "Command blocked by security policy";
      logger.security(reason, command);
      throw new Error(reason);
    }

    // 2. Legacy mode keeps the v1.2.1 allowedDirectories CWD gate.
    // Schema-v2 ask/full terminal is not constrained by folder grants.
    const config = configManager.getConfig();
    if (configManager.getConfigMode() === "legacy") {
      const cwdCheck = configManager.isPathAllowed(cwd);
      if (!cwdCheck.allowed && config.allowSystemExecution === false) {
        const reason = cwdCheck.reason || `Working directory "${cwd}" is not permitted`;
        logger.security(reason, command);
        throw new Error(reason);
      }
    }

    const taskId = randomUUID().slice(0, 8);
    const utf8Setup =
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new(); " +
      "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new(); " +
      "$OutputEncoding = [System.Text.UTF8Encoding]::new(); ";
    const fullCommand = utf8Setup + command;
    const preferPwsh = config.preferPwsh !== false;
    const executable = getPowerShellExecutable(preferPwsh);

    const child = spawn(
      executable,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", fullCommand],
      {
        cwd,
        windowsHide: true,
        env: getCleanChildEnv(options.env),
      }
    );

    const task: BackgroundTask = {
      id: taskId,
      command,
      cwd,
      pid: child.pid,
      startTime: new Date().toISOString(),
      status: "running",
      outputBuffer: [],
      process: child,
    };

    let totalBufferBytes = 0;
    const maxBufferBytes = 1 * 1024 * 1024; // 1 MB cap

    const appendOutput = (chunk: Buffer) => {
      const lines = chunk.toString("utf-8").split(/\r?\n/);
      for (const line of lines) {
        if (!line && lines.length === 1) continue;
        const lineBytes = Buffer.byteLength(line, "utf-8");
        task.outputBuffer.push(line);
        totalBufferBytes += lineBytes;
        while (task.outputBuffer.length > this.maxBufferLines || totalBufferBytes > maxBufferBytes) {
          const removed = task.outputBuffer.shift();
          if (removed) {
            totalBufferBytes -= Buffer.byteLength(removed, "utf-8");
          }
        }
      }
    };

    child.stdout?.on("data", appendOutput);
    child.stderr?.on("data", appendOutput);

    child.on("close", (code) => {
      task.endTime = new Date().toISOString();
      task.exitCode = code;
      if (task.status === "running") {
        task.status = code === 0 ? "completed" : "failed";
      }
      logger.info(`Background task [${taskId}] exited`, `Exit code: ${code}`);
    });

    child.on("error", (err) => {
      task.endTime = new Date().toISOString();
      task.status = "failed";
      task.outputBuffer.push(`[Process Error]: ${err.message}`);
      logger.error(`Background task [${taskId}] error`, err.message);
    });

    this.tasks.set(taskId, task);

    // Prune oldest completed tasks if exceeding retention limit
    if (this.tasks.size > this.maxRetainedTasks) {
      for (const [id, t] of this.tasks.entries()) {
        if (t.status !== "running") {
          this.tasks.delete(id);
          break;
        }
      }
    }

    logger.info(`Background task started [${taskId}]`, `PID: ${child.pid} | Command: ${command}`);

    return {
      id: task.id,
      command: task.command,
      cwd: task.cwd,
      pid: task.pid,
      startTime: task.startTime,
      status: task.status,
      outputLinesCount: 0,
    };
  }

  /**
   * Return true only for a currently-running PID that belongs to a task
   * started by this TaskManager. Completed/killed task PIDs are deliberately
   * excluded to avoid PID-reuse confusion.
   */
  public ownsRunningPid(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    for (const task of this.tasks.values()) {
      if (task.status === "running" && task.pid === pid) {
        return true;
      }
    }
    return false;
  }

  /**
   * List all background tasks
   */
  public listTasks(): TaskSummary[] {
    return Array.from(this.tasks.values()).map((t) => ({
      id: t.id,
      command: t.command,
      cwd: t.cwd,
      pid: t.pid,
      startTime: t.startTime,
      endTime: t.endTime,
      status: t.status,
      exitCode: t.exitCode,
      outputLinesCount: t.outputBuffer.length,
    }));
  }

  /**
   * Get buffered logs for a task
   */
  public getTaskLogs(
    taskId: string,
    tailLines = 100,
    options: { compact?: boolean } = {}
  ): { logs: string; task: TaskSummary } {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Background task "${taskId}" not found`);
    }

    const sliced = task.outputBuffer.slice(-tailLines);
    const rendered = options.compact ? compactBuildLogs(sliced) : sliced;
    return {
      logs: rendered.join("\n"),
      task: {
        id: task.id,
        command: task.command,
        cwd: task.cwd,
        pid: task.pid,
        startTime: task.startTime,
        endTime: task.endTime,
        status: task.status,
        exitCode: task.exitCode,
        outputLinesCount: task.outputBuffer.length,
      },
    };
  }

  /**
   * Wait up to waitMs for a running task to finish (without killing it), then return trailing logs.
   */
  public async waitForTaskLogs(
    taskId: string,
    tailLines = 100,
    waitMs = 0,
    options: { compact?: boolean } = {}
  ): Promise<{ logs: string; task: TaskSummary }> {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Background task "${taskId}" not found`);
    }

    const effectiveWaitMs =
      typeof waitMs === "number" && Number.isFinite(waitMs) && waitMs > 0
        ? Math.min(Math.floor(waitMs), 15_000)
        : 0;

    if (effectiveWaitMs > 0 && task.status === "running") {
      const deadline = Date.now() + effectiveWaitMs;
      await new Promise<void>((resolve) => {
        let settled = false;
        let pollTimer: NodeJS.Timeout | undefined;
        let deadlineTimer: NodeJS.Timeout | undefined;

        const finish = () => {
          if (settled) return;
          settled = true;
          if (pollTimer) clearInterval(pollTimer);
          if (deadlineTimer) clearTimeout(deadlineTimer);
          task.process?.off("close", finish);
          task.process?.off("exit", finish);
          task.process?.off("error", finish);
          resolve();
        };

        task.process?.once("close", finish);
        task.process?.once("exit", finish);
        task.process?.once("error", finish);

        pollTimer = setInterval(() => {
          if (task.status !== "running" || Date.now() >= deadline) {
            finish();
          }
        }, 150);
        if (pollTimer.unref) pollTimer.unref();

        deadlineTimer = setTimeout(finish, effectiveWaitMs);
        if (deadlineTimer.unref) deadlineTimer.unref();

        if (task.status !== "running") {
          finish();
        }
      });
    }

    return this.getTaskLogs(taskId, tailLines, options);
  }

  /**
   * Send text to standard input of a running background task
   */
  public sendInput(taskId: string, input: string): { success: boolean } {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Background task "${taskId}" not found`);
    }
    if (task.status !== "running" || !task.process || !task.process.stdin) {
      throw new Error(`Task "${taskId}" is not currently running (status: ${task.status})`);
    }

    task.process.stdin.write(input + "\n");
    return { success: true };
  }

  private terminateProcess(task: BackgroundTask): void {
    if (!task.process || task.status !== "running") return;
    task.status = "killed";
    if (task.pid && process.platform === "win32") {
      try {
        execSync(`taskkill /pid ${task.pid} /T /F`, { stdio: "ignore" });
        return;
      } catch {
        // Fallback to standard process kill
      }
    }
    try {
      task.process.kill("SIGKILL");
    } catch {
      // process might already be dead
    }
  }

  /**
   * Terminate a background task
   */
  public killTask(taskId: string): { success: boolean } {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`Background task "${taskId}" not found`);
    }

    this.terminateProcess(task);
    return { success: true };
  }

  /**
   * Terminate all background tasks on server shutdown
   */
  public killAll(): void {
    for (const task of this.tasks.values()) {
      this.terminateProcess(task);
    }
  }
}

export const taskManager = TaskManager.getInstance();
