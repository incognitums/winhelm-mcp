import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runPowerShell } from "../engine/powershell-runner.js";
import { taskManager } from "../engine/task-manager.js";
import { ConfigManager } from "../config/config-manager.js";
import { registerTracedTool } from "./tool-wrapper.js";

export function registerTerminalTools(server: McpServer): void {
  // 1. Synchronous PowerShell Execution
  registerTracedTool(
    server,
    "terminal_run",
    {
      command: z.string().describe("PowerShell command to execute"),
      cwd: z.string().optional().describe("Working directory for command execution"),
      timeout_ms: z
        .number()
        .optional()
        .describe("Maximum execution time in milliseconds (default: 15000)"),
      allow_nonzero_exit: z
        .boolean()
        .optional()
        .describe(
          "When true, return structured JSON { exitCode, stdout, stderr, durationMs } without setting isError=true on non-zero exit codes (default: false)."
        ),
    },
    async ({ command, cwd, timeout_ms, allow_nonzero_exit = false }) => {
      if (ConfigManager.getInstance().isReadOnly()) {
        return {
          content: [{ type: "text", text: "Execution blocked: Server is operating in read-only mode." }],
          isError: true,
        };
      }
      try {
        const effectiveTimeout = timeout_ms ?? 15_000;
        const startedAt = Date.now();
        const res = await runPowerShell(command, { cwd, timeoutMs: effectiveTimeout });
        const durationMs = Date.now() - startedAt;

        if (allow_nonzero_exit) {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    exitCode: res.exitCode,
                    stdout: res.stdout,
                    stderr: res.stderr,
                    timedOut: res.timedOut,
                    durationMs,
                  },
                  null,
                  2
                ),
              },
            ],
            isError: false,
          };
        }

        let output = "";
        if (res.timedOut) {
          output += `[Command timed out after ${effectiveTimeout}ms]\n`;
        }
        if (res.stdout) output += res.stdout;
        if (res.stderr) output += (output ? "\n[STDERR]\n" : "") + res.stderr;
        if (!output) output = `(Command finished with exit code ${res.exitCode} and no output)`;

        return {
          content: [{ type: "text", text: output }],
          isError: res.exitCode !== 0,
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Execution failed: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  // 2. Start Long-Running Background Task
  registerTracedTool(
    server,
    "terminal_task_start",
    {
      command: z.string().describe("Command to run in background (e.g. dev servers, watcher, long builds)"),
      cwd: z.string().optional().describe("Working directory for task execution"),
    },
    async ({ command, cwd }) => {
      if (ConfigManager.getInstance().isReadOnly()) {
        return {
          content: [{ type: "text", text: "Task execution blocked: Server is operating in read-only mode." }],
          isError: true,
        };
      }
      try {
        const task = taskManager.startTask(command, cwd);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                {
                  message: `Background task started successfully with ID: ${task.id}`,
                  task,
                },
                null,
                2
              ),
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Failed to start background task: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  // 3. List All Background Tasks
  registerTracedTool(server, "terminal_task_list", {}, async () => {
    try {
      const tasks = taskManager.listTasks();
      return {
        content: [{ type: "text", text: JSON.stringify(tasks, null, 2) }],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `Failed to list tasks: ${(err as Error).message}` }],
        isError: true,
      };
    }
  });

  // 4. View Background Task Output Logs
  registerTracedTool(
    server,
    "terminal_task_logs",
    {
      task_id: z.string().describe("Task ID returned from terminal_task_start"),
      tail_lines: z.number().optional().describe("Number of trailing lines to view (default: 100)"),
      wait_ms: z
        .number()
        .int()
        .min(0)
        .max(15000)
        .optional()
        .describe(
          "Optional milliseconds to wait for task completion or new output before returning (default: 0, max: 15000)."
        ),
      compact: z
        .boolean()
        .optional()
        .describe(
          "Collapse repetitive Cargo/Gradle progress lines to save context tokens (default: false)."
        ),
    },
    async ({ task_id, tail_lines = 100, wait_ms = 0, compact = false }) => {
      try {
        const res =
          wait_ms > 0
            ? await taskManager.waitForTaskLogs(task_id, tail_lines, wait_ms, { compact })
            : taskManager.getTaskLogs(task_id, tail_lines, { compact });
        return {
          content: [
            {
              type: "text",
              text: `=== Background Task Logs [${task_id}] (Status: ${res.task.status}) ===\n${res.logs || "(No output produced yet)"}`,
            },
          ],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Failed to get task logs: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  // 5. Send Input to Background Task
  registerTracedTool(
    server,
    "terminal_task_send",
    {
      task_id: z.string().describe("Task ID of running background process"),
      input: z.string().describe("Text input to send to stdin"),
    },
    async ({ task_id, input }) => {
      try {
        taskManager.sendInput(task_id, input);
        return {
          content: [{ type: "text", text: `Input successfully sent to task ${task_id}` }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Failed to send input: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );

  // 6. Kill Background Task
  registerTracedTool(
    server,
    "terminal_task_kill",
    {
      task_id: z.string().describe("Task ID to terminate"),
    },
    async ({ task_id }) => {
      try {
        taskManager.killTask(task_id);
        return {
          content: [{ type: "text", text: `Background task ${task_id} terminated.` }],
        };
      } catch (err) {
        return {
          content: [{ type: "text", text: `Failed to kill task: ${(err as Error).message}` }],
          isError: true,
        };
      }
    }
  );
}
