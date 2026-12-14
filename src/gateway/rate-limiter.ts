import type { Request, Response, NextFunction } from "express";
import { logger } from "../utils/logger.js";
import { ConfigManager } from "../config/config-manager.js";

interface ClientRecord {
  count: number;
  resetTime: number;
}

export class RateLimiter {
  private clients = new Map<string, ClientRecord>();
  private cleanupTimer: NodeJS.Timeout;

  constructor() {
    // Prune stale records every minute
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, record] of this.clients.entries()) {
        if (now > record.resetTime) {
          this.clients.delete(key);
        }
      }
    }, 60000);
    this.cleanupTimer.unref();
  }

  public middleware() {
    return (req: Request, res: Response, next: NextFunction): void => {
      // Exclude internal monitor & health endpoints from rate limiting
      if (
        req.path === "/health" ||
        req.path === "/" ||
        req.path === "/dashboard" ||
        req.path.startsWith("/api/monitor")
      ) {
        return next();
      }

      const config = ConfigManager.getInstance().getConfig();
      const baseLimit = config.rateLimitPerMinute || 120;
      const ip = req.ip || req.socket.remoteAddress || "global";
      const rawSid = req.headers["mcp-session-id"];
      const sessionId = typeof rawSid === "string" ? rawSid.trim() : "";
      const isLoopback =
        ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";

      // Key authenticated MCP sessions separately so multiple agents behind a
      // local reverse proxy (127.0.0.1) do not share one 120 req/min bucket.
      const key = sessionId ? `sess:${sessionId}` : `ip:${ip}`;
      const limit = !sessionId && isLoopback ? Math.max(baseLimit, 600) : baseLimit;
      const now = Date.now();

      let record = this.clients.get(key);
      if (!record || now > record.resetTime) {
        record = { count: 1, resetTime: now + 60000 };
        this.clients.set(key, record);
        return next();
      }

      record.count++;
      if (record.count > limit) {
        logger.security(`Rate limit exceeded (${record.count}/${limit} req/min)`, `IP: ${key}`);
        res.status(429).json({
          error: "Too Many Requests",
          message: `Rate limit of ${limit} requests per minute exceeded. Please slow down.`,
          retryAfterSeconds: Math.ceil((record.resetTime - now) / 1000),
        });
        return;
      }

      next();
    };
  }
}
