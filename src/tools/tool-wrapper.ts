import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { logger } from "../utils/logger.js";
import { ConfigManager } from "../config/config-manager.js";
import { isToolInProfile } from "../config/profiles.js";
import type { SchemaV2PermissionConfig } from "../config/schema-v2.js";
import { evaluateSchemaV2ToolAccess } from "../permissions/tool-access.js";
import { getApprovalEngine } from "../approval/runtime.js";
import { runToolWithHybridApproval } from "../approval/tool-flow.js";
import {
  approvalSessionKey,
  getProvenanceTracker,
} from "../approval/provenance.js";
import { isRecoveryToolName } from "./registry.js";
import { getToolMetadata } from "./metadata.js";
import { getServerRuntimeContext } from "../gateway/session-context.js";
import { taskManager } from "../engine/task-manager.js";
import { inspectProcessTargets } from "../engine/system.js";
import { classifyToolMandatoryConfirmation } from "../permissions/mandatory-confirmation.js";
import { preflightAbsoluteDeny } from "../permissions/preapproval-absolute-deny.js";
import { normalizeSchemaV2ToolErrorResult } from "../errors/tool-error.js";
import { translate as t } from "../i18n/messages.js";

const MAX_CONCURRENT_TOOLS = Math.max(
  1,
  Number.parseInt(process.env.WINHELM_MAX_CONCURRENT_TOOLS || "6", 10) || 6
);
const DEFAULT_TOOL_SOFT_TIMEOUT_MS = Math.max(
  1000,
  Number.parseInt(process.env.WINHELM_TOOL_TIMEOUT_MS || "15000", 10) || 15000
);
const LONG_RUNNING_TOOLS = new Set([
  "command_run",
  "command_wait",
  "terminal_run",
]);

interface SessionSemaphoreState {
  active: number;
  queue: Array<() => void>;
}

const sessionSemaphores = new Map<string, SessionSemaphoreState>();

async function withSessionToolSemaphore<T>(
  semaphoreKey: string,
  signal: AbortSignal,
  fn: () => Promise<T>
): Promise<T> {
  let state = sessionSemaphores.get(semaphoreKey);
  if (!state) {
    state = { active: 0, queue: [] };
    sessionSemaphores.set(semaphoreKey, state);
  }

  if (state.active >= MAX_CONCURRENT_TOOLS) {
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error("TOOL_SOFT_TIMEOUT: Aborted while waiting for tool slot"));
        return;
      }
      const onSlot = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        const idx = state!.queue.indexOf(onSlot);
        if (idx !== -1) state!.queue.splice(idx, 1);
        reject(new Error("TOOL_SOFT_TIMEOUT: Timed out while waiting for tool slot"));
      };
      state!.queue.push(onSlot);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  state.active++;
  try {
    return await fn();
  } finally {
    state.active--;
    const next = state.queue.shift();
    if (next) {
      next();
    } else if (state.active === 0 && state.queue.length === 0) {
      sessionSemaphores.delete(semaphoreKey);
    }
  }
}

function getSoftTimeoutMs(name: string, args: any): number | null {
  if (LONG_RUNNING_TOOLS.has(name)) return null;
  if (typeof args?.timeout_ms === "number" || typeof args?.timeoutMs === "number") {
    return null;
  }
  if (typeof args?.wait_ms === "number" && Number.isFinite(args.wait_ms) && args.wait_ms > 0) {
    return Math.min(Math.max(args.wait_ms + 2000, DEFAULT_TOOL_SOFT_TIMEOUT_MS), 18000);
  }
  return DEFAULT_TOOL_SOFT_TIMEOUT_MS;
}

function createPolicyError(
  code: string,
  message: string,
  userAction?: string,
  details?: Record<string, unknown>
): any {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({
          error: {
            code,
            message,
            ...(userAction ? { userAction } : {}),
            ...(details ? { details } : {}),
          },
        }),
      },
    ],
  };
}

function logAndReturnPolicyError(
  name: string,
  startTime: number,
  code: string,
  message: string,
  userAction?: string,
  details?: Record<string, unknown>
): any {
  const res = createPolicyError(code, message, userAction, details);
  logger.toolFail(name, Date.now() - startTime, res.content[0].text);
  return res;
}

/**
 * Wraps a tool execution with performance timing, ANSI terminal logging, and memory telemetry.
 *
 * Legacy mode preserves the v1.2.1 profile-registration filter.
 * Schema-v2/invalid modes expose the current tool surface, but execution remains
 * fail-closed until the v2 path/tool permission layer is wired in.
 */
export function registerTracedTool(
  server: McpServer,
  name: string,
  schema: any,
  handler: (args: any, extra: any) => Promise<any>
): void {
  const configManager = ConfigManager.getInstance();
  const config = configManager.getConfig();
  const configMode = configManager.getConfigMode();
  const recoveryTool = isRecoveryToolName(name);

  if (configMode === "legacy" && !recoveryTool) {
    const profile = config.profile || "full";
    if (!isToolInProfile(name, profile, config.customTools)) {
      return;
    }
  }

  const wrappedHandler = async (args: any, extra: any) => {
    const startTime = Date.now();
    logger.toolStart(name, args);

    const liveConfigManager = ConfigManager.getInstance();
    const liveMode = liveConfigManager.getConfigMode();
    const provenance = getProvenanceTracker();
    const runtimeContext = getServerRuntimeContext(server);
    const effectiveSessionId =
      extra?.sessionId ?? runtimeContext?.sessionId;
    const effectivePrincipalId =
      extra?.principalId ?? runtimeContext?.durablePrincipalId;
    const sessionKey = approvalSessionKey(effectiveSessionId);
    const baseExecutionExtra = {
      ...extra,
      ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
      ...(effectivePrincipalId ? { principalId: effectivePrincipalId } : {}),
    };

    const executeAndRecord = async (executionExtra: any) => {
      const softTimeoutMs = getSoftTimeoutMs(name, args);
      const execController = new AbortController();
      const mergedExtra = executionExtra?.signal
        ? executionExtra
        : { ...executionExtra, signal: execController.signal };

      let timer: NodeJS.Timeout | undefined;
      try {
        const runWithSemaphore = () =>
          withSessionToolSemaphore(sessionKey, execController.signal, () =>
            handler(args, mergedExtra)
          );

        const result =
          softTimeoutMs === null
            ? await runWithSemaphore()
            : await Promise.race([
                runWithSemaphore(),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => {
                    execController.abort();
                    reject(
                      new Error(
                        `TOOL_SOFT_TIMEOUT: Tool "${name}" exceeded ${softTimeoutMs}ms soft limit`
                      )
                    );
                  }, softTimeoutMs);
                  if (timer.unref) timer.unref();
                }),
              ]);
        provenance.recordResult(
          sessionKey,
          name,
          args ?? {},
          result
        );
        return result;
      } catch (err) {
        provenance.recordThrownError(
          sessionKey,
          name,
          args ?? {},
          err
        );
        if (
          err instanceof Error &&
          err.message.startsWith("TOOL_SOFT_TIMEOUT:")
        ) {
          return createPolicyError(
            "TOOL_TIMEOUT",
            err.message.replace("TOOL_SOFT_TIMEOUT: ", ""),
            "Retry with a narrower scope or path."
          );
        }
        throw err;
      } finally {
        if (timer) clearTimeout(timer);
      }
    };

    let executeTool = () => executeAndRecord(baseExecutionExtra);

    if (liveMode === "invalid" && !recoveryTool) {
      return logAndReturnPolicyError(
        name,
        startTime,
        "CONFIGURATION_UNAVAILABLE",
        "WinHelm configuration is invalid; tool execution is fail-closed.",
        t("action.config.repair"),
        { validationErrors: [...liveConfigManager.getConfigValidationErrors()] }
      );
    }

    if (liveMode === "v2" && !recoveryTool) {
      const liveConfig =
        liveConfigManager.getConfig() as unknown as SchemaV2PermissionConfig;
      let access = evaluateSchemaV2ToolAccess(
        name,
        args ?? {},
        liveConfig,
        { deferApprovalDecision: true }
      );

      if (access.decision === "deny") {
        return logAndReturnPolicyError(
          name,
          startTime,
          access.code,
          access.reason,
          access.userAction,
          access.pathChecks || access.details
            ? {
                ...(access.pathChecks
                  ? {
                      pathChecks: access.pathChecks.map((check) => ({
                        code: check.code,
                        reason: check.reason,
                        canonicalPath: check.canonicalPath,
                        matchedFolder:
                          check.matchedFolder?.alias ??
                          check.matchedFolder?.path,
                      })),
                    }
                  : {}),
                ...(access.details ?? {}),
              }
            : undefined
        );
      }

      // Dynamic/security-sensitive Absolute Deny checks must complete before
      // Mandatory Confirmation or ApprovalEngine.request(). Execution-time
      // handlers retain the same checks for TOCTOU-sensitive revalidation.
      const absoluteDeny = await preflightAbsoluteDeny(
        name,
        args ?? {},
        liveConfig,
        liveConfigManager
      );
      if (absoluteDeny) {
        return logAndReturnPolicyError(
          name,
          startTime,
          absoluteDeny.code,
          absoluteDeny.reason,
          absoluteDeny.userAction,
          absoluteDeny.details
        );
      }

      // Only after Absolute-Deny preflight may the explicit confirmation floor
      // and Approval Mode evaluator turn an otherwise permitted call into ASK
      // or AUTO. This second pass reuses the same static/path rules.
      access = evaluateSchemaV2ToolAccess(
        name,
        args ?? {},
        liveConfig
      );
      if (access.decision === "deny") {
        return logAndReturnPolicyError(
          name,
          startTime,
          access.code,
          access.reason,
          access.userAction,
          access.pathChecks || access.details
            ? {
                ...(access.pathChecks
                  ? {
                      pathChecks: access.pathChecks.map((check) => ({
                        code: check.code,
                        reason: check.reason,
                        canonicalPath: check.canonicalPath,
                        matchedFolder:
                          check.matchedFolder?.alias ??
                          check.matchedFolder?.path,
                      })),
                    }
                  : {}),
                ...(access.details ?? {}),
              }
            : undefined
        );
      }

      if (access.decision === "allow") {
        const mandatory = classifyToolMandatoryConfirmation(
          name,
          args ?? {},
          taskManager,
          liveConfig.approval.mode
        );
        if (mandatory.required) {
          access = {
            decision: "ask",
            code: "APPROVAL_REQUIRED",
            reason:
              mandatory.reason ??
              "This action requires explicit human confirmation.",
            userAction: t("action.approve.generic"),
            details: mandatory.code
              ? { mandatoryConfirmation: mandatory.code }
              : undefined,
          };
        }
      }

      if (access.decision === "ask") {
        const originalArgs = args ?? {};
        let approvalArgs = originalArgs;
        if (name === "process_kill") {
          const unresolvedIdentity = [
            {
              ...(typeof originalArgs.pid === "number"
                ? { pid: originalArgs.pid }
                : {}),
              ...(typeof originalArgs.name === "string"
                ? { name: originalArgs.name }
                : {}),
              publisher: null,
            },
          ];

          let identities: Awaited<
            ReturnType<typeof inspectProcessTargets>
          > = [];
          try {
            identities = await inspectProcessTargets(
              originalArgs.pid,
              originalArgs.name
            );
          } catch {
            identities = [];
          }

          approvalArgs = {
            ...originalArgs,
            processIdentity:
              identities.length > 0
                ? identities
                : unresolvedIdentity,
          };
        }

        const executionController = new AbortController();
        const executionExtra = {
          ...baseExecutionExtra,
          signal: executionController.signal,
        };
        const requestId =
          typeof extra?.requestId === "string" ||
          typeof extra?.requestId === "number"
            ? extra.requestId
            : undefined;

        executeTool = () =>
          runToolWithHybridApproval({
            engine: getApprovalEngine(),
            tool: name,
            args: approvalArgs,
            // Retry dedupe must key on what the caller actually asked for;
            // probed identity is display metadata and may differ per attempt.
            fingerprintArgs: originalArgs,
            approval: liveConfig.approval,
            context: {
              sessionId: effectiveSessionId,
              requestId,
              signal: extra?.signal,
            },
            execute: () => executeAndRecord(executionExtra),
          });
      }
    }

    try {
      const rawRes = await executeTool();
      const res =
        liveMode === "v2"
          ? normalizeSchemaV2ToolErrorResult(
              rawRes,
              "TOOL_EXECUTION_FAILED",
              t("action.error.review")
            )
          : rawRes;
      const durationMs = Date.now() - startTime;

      if (res && res.isError) {
        const errorText = res.content?.[0]?.text || "Tool reported error";
        logger.toolFail(name, durationMs, errorText);
      } else {
        let summary: string | undefined;
        if (res && Array.isArray(res.content) && res.content[0]) {
          const first = res.content[0];
          if (first.type === "image") {
            summary = `[Image Binary: ${first.mimeType || "image/png"}]`;
          } else if (first.text) {
            summary = first.text.replace(/\r?\n/g, " ").trim();
          }
        }
        logger.toolDone(name, durationMs, summary);
      }
      return res;
    } catch (err: any) {
      const durationMs = Date.now() - startTime;
      logger.toolFail(name, durationMs, err.message || String(err));
      throw err;
    }
  };

  const metadata = getToolMetadata(name);
  server.registerTool(
    name,
    {
      title: metadata.title,
      description: metadata.description,
      inputSchema: schema,
      annotations: metadata.annotations,
    },
    wrappedHandler
  );
}
