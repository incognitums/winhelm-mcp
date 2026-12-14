import fs from "node:fs/promises";
import { existsSync, createReadStream, statSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type {
  ArchiveListEntry,
  ArchiveListResult,
  ArchiveResult,
  DirectoryEntry,
  FileCopyResult,
  FileDeleteResult,
  FileEditResult,
  FileHashResult,
  FileMoveResult,
  FileReadResult,
  FileTailResult,
  FileWriteResult,
  SearchMatch,
} from "../types/index.js";
import { ConfigManager } from "../config/config-manager.js";
import { runPowerShell } from "./powershell-runner.js";
import { appendFileProvenanceRecord } from "../approval/file-provenance.js";
import {
  findHardlinkAliasesInDirectory,
  getProtectedObjectRegistry,
} from "../permissions/object-identity.js";

export const DEFAULT_EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  ".gradle",
  "dist",
  "logs",
  "build",
  "out",
  "target",
  "__pycache__",
  "venv",
  "coverage",
]);

export function isExcludedDirectory(name: string, customExcludes?: string[]): boolean {
  if (name.startsWith(".")) return true;
  if (DEFAULT_EXCLUDED_DIRS.has(name)) return true;
  if (customExcludes && customExcludes.includes(name)) return true;
  return false;
}

/**
 * Read file with optional line range and line limit safeguard
 */
export async function readFileContent(
  filePath: string,
  startLine?: number,
  endLine?: number
): Promise<FileReadResult> {
  const configManager = ConfigManager.getInstance();
  const pathCheck = configManager.checkPathAccess(filePath, "read");
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const resolved = path.resolve(filePath);
  const data = await fs.readFile(resolved, "utf-8");
  const lines = data.split(/\r?\n/);
  const total = lines.length;

  const config = configManager.getConfig();
  const maxLimit = config.fileReadLineLimit || 2000;

  if (startLine !== undefined || endLine !== undefined) {
    const s = Math.max(1, startLine || 1);
    const e = Math.min(total, endLine || total);
    const count = e - s + 1;

    if (count > maxLimit) {
      throw new Error(
        `Requested line count (${count}) exceeds fileReadLineLimit (${maxLimit}). Please specify a smaller range.`
      );
    }

    const sliced = lines.slice(s - 1, e);
    const numbered = sliced.map((line, idx) => `${s + idx}: ${line}`).join("\n");
    return {
      content: numbered,
      totalLines: total,
      startLine: s,
      endLine: e,
      filePath: resolved,
    };
  }

  if (total > maxLimit) {
    // If the file is very large and no range specified, truncate to maxLimit with notice
    const sliced = lines.slice(0, maxLimit);
    const numbered = sliced.map((line, idx) => `${idx + 1}: ${line}`).join("\n");
    return {
      content: `${numbered}\n\n[Note: Output truncated at line ${maxLimit} of ${total}. Use start_line and end_line to inspect further lines.]`,
      totalLines: total,
      startLine: 1,
      endLine: maxLimit,
      filePath: resolved,
    };
  }

  return {
    content: data,
    totalLines: total,
    startLine: 1,
    endLine: total,
    filePath: resolved,
  };
}

/**
 * Write file, creating parent directories if needed
 */
export async function writeFileContent(
  filePath: string,
  content: string
): Promise<FileWriteResult> {
  const configManager = ConfigManager.getInstance();
  if (configManager.isReadOnly()) {
    throw new Error("File write operation is blocked: Server is operating in read-only mode.");
  }

  const pathCheck = configManager.checkPathAccess(filePath, "write", { denyRootMutation: true });
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const resolved = path.resolve(filePath);
  await fs.mkdir(path.dirname(resolved), { recursive: true });
  await fs.writeFile(resolved, content, "utf-8");
  return {
    success: true,
    filePath: resolved,
    bytesWritten: Buffer.byteLength(content, "utf-8"),
  };
}

/**
 * Surgical file edit - replace unique occurrence of oldText with newText
 */
export async function editFileContent(
  filePath: string,
  oldText: string,
  newText: string,
  sessionId?: string
): Promise<FileEditResult> {
  const configManager = ConfigManager.getInstance();
  if (configManager.isReadOnly()) {
    throw new Error("File edit operation is blocked: Server is operating in read-only mode.");
  }

  const pathCheck = configManager.checkPathAccess(filePath, "write", { denyRootMutation: true });
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const resolved = path.resolve(filePath);
  const raw = await fs.readFile(resolved);
  const content = raw.toString("utf-8");

  const occurrences = content.split(oldText).length - 1;
  if (occurrences === 0) {
    throw new Error(`old_text not found in file: ${resolved}`);
  }
  if (occurrences > 1) {
    throw new Error(
      `old_text found ${occurrences} times. Please provide more surrounding lines/context to make it unique.`
    );
  }

  const updated = content.replace(oldText, newText);
  if (updated === content) {
    return { success: true, filePath: resolved };
  }

  const beforeSha256 = createHash("sha256").update(raw).digest("hex");
  const updatedBytes = Buffer.from(updated, "utf-8");
  const afterSha256 = createHash("sha256").update(updatedBytes).digest("hex");

  await fs.writeFile(resolved, updatedBytes);

  if (sessionId) {
    try {
      await appendFileProvenanceRecord({
        session_id: sessionId,
        tool: "file_edit",
        action: "modify",
        path: resolved,
        before_sha256: beforeSha256,
        after_sha256: afterSha256,
        operator: "AI_AGENT",
      });
    } catch (err) {
      console.error(
        `[WinHelm] File provenance journal write failed for ${resolved}:`,
        (err as Error).message
      );
    }
  }

  return { success: true, filePath: resolved };
}

/**
 * List files and directories
 */
export async function listDirectory(
  dirPath = ".",
  recursive = false,
  maxEntries = 500,
  includeIgnored = false
): Promise<DirectoryEntry[]> {
  const configManager = ConfigManager.getInstance();
  const pathCheck = configManager.checkPathAccess(dirPath, "read");
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const customExcludes = configManager.getConfig().searchExcludeDirs;
  const resolved = path.resolve(dirPath);
  const results: DirectoryEntry[] = [];

  async function scan(currentDir: string, depth = 0): Promise<void> {
    if (results.length >= maxEntries) return;
    const entries = await fs.readdir(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      if (results.length >= maxEntries) break;
      const full = path.join(currentDir, entry.name);
      const isDir = entry.isDirectory();
      let size: number | null = null;
      let mtime: Date | null = null;

      try {
        const stat = await fs.stat(full);
        size = stat.size;
        mtime = stat.mtime;
      } catch {
        // ignore inaccessible files
      }

      results.push({
        name: entry.name,
        path: full,
        type: isDir ? "directory" : "file",
        sizeBytes: isDir ? null : size,
        modifiedAt: mtime ? mtime.toISOString() : null,
      });

      if (
        recursive &&
        isDir &&
        depth < 3 &&
        results.length < maxEntries &&
        (includeIgnored || !isExcludedDirectory(entry.name, customExcludes))
      ) {
        await scan(full, depth + 1);
      }
    }
  }

  await scan(resolved);
  return results;
}

/**
 * Search text inside files (simple & fast recursive search)
 */
export async function searchInFiles(
  query: string,
  targetPath = ".",
  filePattern = "",
  includeIgnored = false
): Promise<SearchMatch[]> {
  const configManager = ConfigManager.getInstance();
  const pathCheck = configManager.checkPathAccess(targetPath, "read");
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const customExcludes = configManager.getConfig().searchExcludeDirs;
  const resolved = path.resolve(targetPath);
  const matches: SearchMatch[] = [];

  async function walk(dir: string, depth = 0): Promise<void> {
    if (depth > 4 || matches.length >= 100) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (matches.length >= 100) break;
      if (!includeIgnored && isExcludedDirectory(entry.name, customExcludes)) {
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        const dirCheck = configManager.checkPathAccess(full, "read");
        if (!dirCheck.allowed) {
          continue;
        }
        await walk(full, depth + 1);
      } else {
        if (filePattern && !entry.name.includes(filePattern.replace("*", ""))) {
          continue;
        }
        const fileCheck = configManager.checkPathAccess(full, "read");
        if (!fileCheck.allowed) {
          continue;
        }
        try {
          const content = await fs.readFile(full, "utf-8");
          const lines = content.split(/\r?\n/);
          lines.forEach((line, idx) => {
            if (line.toLowerCase().includes(query.toLowerCase())) {
              matches.push({
                file: full,
                line: idx + 1,
                text: line.trim(),
              });
            }
          });
        } catch {
          // ignore binary / unreadable files
        }
      }
    }
  }

  await walk(resolved);
  return matches.slice(0, 100); // cap to 100 matches
}

/**
 * Safely delete a file or directory by sending it to the Windows Recycle Bin
 */
export async function deleteFileToRecycleBin(targetPath: string): Promise<FileDeleteResult> {
  const configManager = ConfigManager.getInstance();
  if (configManager.isReadOnly()) {
    throw new Error("Operation blocked: Server is running in read-only mode.");
  }

  const pathCheck = configManager.checkPathAccess(targetPath, "write", { denyRootMutation: true });
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const resolved = path.resolve(targetPath);
  if (!existsSync(resolved)) {
    throw new Error(`Path not found: ${targetPath}`);
  }

  const stat = await fs.stat(resolved);
  const isDir = stat.isDirectory();

  const psCmd = isDir
    ? `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($env:WH_ARG_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')`
    : `Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($env:WH_ARG_PATH, 'OnlyErrorDialogs', 'SendToRecycleBin')`;

  await runPowerShell(psCmd, { timeoutMs: 15000, env: { WH_ARG_PATH: resolved } });
  return {
    success: true,
    path: resolved,
    movedToRecycleBin: true,
  };
}

/**
 * Move or rename a file or directory
 */
export async function moveFile(
  sourcePath: string,
  destPath: string,
  overwrite = false
): Promise<FileMoveResult> {
  const configManager = ConfigManager.getInstance();
  if (configManager.isReadOnly()) {
    throw new Error("Operation blocked: Server is running in read-only mode.");
  }

  const srcCheck = configManager.checkPathAccess(sourcePath, "write", { denyRootMutation: true });
  if (!srcCheck.allowed) {
    throw new Error(srcCheck.reason);
  }

  const dstCheck = configManager.checkPathAccess(destPath, "write", { denyRootMutation: true });
  if (!dstCheck.allowed) {
    throw new Error(dstCheck.reason);
  }

  const resolvedSource = path.resolve(sourcePath);
  const resolvedDest = path.resolve(destPath);

  if (!existsSync(resolvedSource)) {
    throw new Error(`Source path not found: ${sourcePath}`);
  }
  if (existsSync(resolvedDest) && !overwrite) {
    throw new Error(`Destination already exists: ${destPath}`);
  }

  await fs.mkdir(path.dirname(resolvedDest), { recursive: true });

  try {
    await fs.rename(resolvedSource, resolvedDest);
  } catch (err: any) {
    // Cross-partition fallback (EXDEV)
    if (err?.code === "EXDEV") {
      await fs.cp(resolvedSource, resolvedDest, { recursive: true, force: overwrite });
      await fs.rm(resolvedSource, { recursive: true, force: true });
    } else {
      throw err;
    }
  }

  return {
    success: true,
    from: resolvedSource,
    to: resolvedDest,
  };
}

/**
 * Copy a file or directory recursively
 */
export async function copyFileOrDir(
  sourcePath: string,
  destPath: string,
  overwrite = true
): Promise<FileCopyResult> {
  const configManager = ConfigManager.getInstance();
  if (configManager.isReadOnly()) {
    throw new Error("Operation blocked: Server is running in read-only mode.");
  }

  const srcCheck = configManager.checkPathAccess(sourcePath, "read");
  if (!srcCheck.allowed) {
    throw new Error(srcCheck.reason);
  }

  const dstCheck = configManager.checkPathAccess(destPath, "write", { denyRootMutation: true });
  if (!dstCheck.allowed) {
    throw new Error(dstCheck.reason);
  }

  const resolvedSource = path.resolve(sourcePath);
  const resolvedDest = path.resolve(destPath);

  if (!existsSync(resolvedSource)) {
    throw new Error(`Source path not found: ${sourcePath}`);
  }

  const srcStat = await fs.stat(resolvedSource);
  if (srcStat.isDirectory()) {
    const rules = configManager.getProtectedPathRulesSnapshot();
    if (rules.length > 0) {
      const registry = getProtectedObjectRegistry(rules);
      const aliases = findHardlinkAliasesInDirectory(resolvedSource, registry);
      if (aliases.length > 0) {
        throw new Error(
          `Operation blocked: Directory contains hardlink alias to protected object (${aliases[0]})`
        );
      }
    }
  }

  await fs.mkdir(path.dirname(resolvedDest), { recursive: true });
  await fs.cp(resolvedSource, resolvedDest, { recursive: true, force: overwrite });

  return {
    success: true,
    from: resolvedSource,
    to: resolvedDest,
  };
}

/**
 * Compress a directory into a .zip file using native .NET
 */
export async function createZip(sourceDir: string, zipPath: string): Promise<ArchiveResult> {
  const configManager = ConfigManager.getInstance();
  if (configManager.isReadOnly()) {
    throw new Error("Operation blocked: Server is running in read-only mode.");
  }

  const srcCheck = configManager.checkPathAccess(sourceDir, "read");
  if (!srcCheck.allowed) {
    throw new Error(srcCheck.reason);
  }

  const dstCheck = configManager.checkPathAccess(zipPath, "write", { denyRootMutation: true });
  if (!dstCheck.allowed) {
    throw new Error(dstCheck.reason);
  }

  const resolvedSource = path.resolve(sourceDir);
  const resolvedZip = path.resolve(zipPath);

  if (!existsSync(resolvedSource)) {
    throw new Error(`Source path not found: ${sourceDir}`);
  }

  const rules = configManager.getProtectedPathRulesSnapshot();
  if (rules.length > 0) {
    const registry = getProtectedObjectRegistry(rules);
    const aliases = findHardlinkAliasesInDirectory(resolvedSource, registry);
    if (aliases.length > 0) {
      throw new Error(
        `Cannot create zip archive: directory contains hardlink alias to protected object (${aliases[0]})`
      );
    }
  }

  await fs.mkdir(path.dirname(resolvedZip), { recursive: true });
  if (existsSync(resolvedZip)) {
    await fs.unlink(resolvedZip);
  }

  const psCmd = `Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::CreateFromDirectory($env:WH_ARG_SOURCE, $env:WH_ARG_ZIP, [System.IO.Compression.CompressionLevel]::Optimal, $false)`;

  const res = await runPowerShell(psCmd, {
    timeoutMs: 30000,
    env: { WH_ARG_SOURCE: resolvedSource, WH_ARG_ZIP: resolvedZip },
  });
  if (res.exitCode !== 0 && res.stderr) {
    throw new Error(`Failed to create zip archive: ${res.stderr}`);
  }

  return {
    success: true,
    zipPath: resolvedZip,
    targetPath: resolvedSource,
    action: "create",
  };
}

async function listZipEntryNames(zipPath: string): Promise<string[]> {
  const psCmd = [
    "Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction SilentlyContinue",
    "$zip = [System.IO.Compression.ZipFile]::OpenRead($env:WH_ARG_ZIP)",
    "try {",
    "  $names = @($zip.Entries | ForEach-Object { $_.FullName })",
    "  ConvertTo-Json -Compress -InputObject $names",
    "} finally {",
    "  $zip.Dispose()",
    "}",
  ].join("; ");

  const result = await runPowerShell(psCmd, {
    timeoutMs: 15000,
    env: { WH_ARG_ZIP: zipPath },
  });

  if (result.exitCode !== 0) {
    throw new Error(
      `Failed to inspect zip archive: ${result.stderr || result.stdout}`
    );
  }

  const raw = result.stdout.trim();
  if (!raw) return [];

  const parsed = JSON.parse(raw);
  if (Array.isArray(parsed)) {
    return parsed.map((value) => String(value));
  }
  return [String(parsed)];
}

function resolveZipEntryDestination(
  targetDir: string,
  entryName: string
): string {
  const normalizedName = entryName
    .normalize("NFKC")
    .replace(/\//g, path.sep);

  if (!normalizedName || path.isAbsolute(normalizedName)) {
    throw new Error(
      `Unsafe zip entry path is not permitted: ${entryName}`
    );
  }

  const candidate = path.resolve(targetDir, normalizedName);
  const relative = path.relative(targetDir, candidate);
  if (
    relative === ".." ||
    relative.startsWith(".." + path.sep) ||
    path.isAbsolute(relative)
  ) {
    throw new Error(
      `Zip entry escapes the target directory: ${entryName}`
    );
  }

  return candidate;
}

export interface ZipExtractionSecurityPlan {
  resolvedZip: string;
  resolvedTarget: string;
  entryNames: string[];
}

/**
 * Side-effect-free security inspection for archive extraction.
 *
 * This may execute a read-only archive listing, but it never creates the target
 * directory or extracts an entry. The same function is called again immediately
 * before extraction so a changed archive cannot rely on stale pre-approval state.
 */
export async function preflightZipExtractionSecurity(
  zipPath: string,
  targetDir: string
): Promise<ZipExtractionSecurityPlan> {
  const configManager = ConfigManager.getInstance();

  const zipCheck = configManager.checkPathAccess(zipPath, "read");
  if (!zipCheck.allowed) {
    throw new Error(zipCheck.reason);
  }

  const dstCheck = configManager.checkPathAccess(targetDir, "write", {
    denyRootMutation: false,
  });
  if (!dstCheck.allowed) {
    throw new Error(dstCheck.reason);
  }

  const resolvedZip = path.resolve(zipPath);
  const resolvedTarget = path.resolve(targetDir);

  if (!existsSync(resolvedZip)) {
    throw new Error(`Zip archive not found: ${zipPath}`);
  }

  const entryNames = await listZipEntryNames(resolvedZip);
  for (const entryName of entryNames) {
    const destination = resolveZipEntryDestination(
      resolvedTarget,
      entryName
    );
    const entryCheck = configManager.checkPathAccess(
      destination,
      "write",
      { denyRootMutation: false }
    );
    if (!entryCheck.allowed) {
      throw new Error(
        `Zip entry "${entryName}" is blocked: ${entryCheck.reason}`
      );
    }
  }

  return { resolvedZip, resolvedTarget, entryNames };
}

/**
 * Extract a .zip archive to a target directory using native PowerShell Expand-Archive
 */
export async function extractZip(
  zipPath: string,
  targetDir: string,
  overwrite = true
): Promise<ArchiveResult> {
  const configManager = ConfigManager.getInstance();
  if (configManager.isReadOnly()) {
    throw new Error("Operation blocked: Server is running in read-only mode.");
  }

  const { resolvedZip, resolvedTarget } =
    await preflightZipExtractionSecurity(zipPath, targetDir);

  await fs.mkdir(resolvedTarget, { recursive: true });

  const psCmd = `Expand-Archive -LiteralPath $env:WH_ARG_ZIP -DestinationPath $env:WH_ARG_TARGET ${overwrite ? "-Force" : ""}`;

  const res = await runPowerShell(psCmd, {
    timeoutMs: 30000,
    env: { WH_ARG_ZIP: resolvedZip, WH_ARG_TARGET: resolvedTarget },
  });
  if (res.exitCode !== 0 && res.stderr) {
    throw new Error(`Failed to extract zip archive: ${res.stderr}`);
  }

  return {
    success: true,
    zipPath: resolvedZip,
    targetPath: resolvedTarget,
    action: "extract",
  };
}

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const ZIP64_EOCD_SIGNATURE = 0x06064b50;
const CD_FILE_HEADER_SIGNATURE = 0x02014b50;

function parseZipCentralDirectory(buf: Buffer, expectedEntries?: number): ArchiveListEntry[] {
  const entries: ArchiveListEntry[] = [];
  let offset = 0;

  while (offset + 46 <= buf.length) {
    if (expectedEntries !== undefined && entries.length >= expectedEntries) {
      break;
    }
    const sig = buf.readUInt32LE(offset);
    if (sig !== CD_FILE_HEADER_SIGNATURE) {
      throw new Error(`Invalid ZIP central directory entry signature at offset ${offset}`);
    }

    const crc32Num = buf.readUInt32LE(offset + 16);
    let compressedBytes = buf.readUInt32LE(offset + 20);
    let uncompressedBytes = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const externalAttrs = buf.readUInt32LE(offset + 38);

    const recordEnd = offset + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > buf.length) {
      throw new Error("Truncated ZIP central directory entry");
    }

    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");

    if (
      (uncompressedBytes === 0xffffffff || compressedBytes === 0xffffffff) &&
      extraLen >= 4
    ) {
      let extraPos = offset + 46 + nameLen;
      const extraEnd = extraPos + extraLen;
      while (extraPos + 4 <= extraEnd) {
        const headerId = buf.readUInt16LE(extraPos);
        const dataSize = buf.readUInt16LE(extraPos + 2);
        if (extraPos + 4 + dataSize > extraEnd) break;
        if (headerId === 0x0001) {
          let fieldPos = extraPos + 4;
          if (uncompressedBytes === 0xffffffff && fieldPos + 8 <= extraPos + 4 + dataSize) {
            uncompressedBytes = Number(buf.readBigUInt64LE(fieldPos));
            fieldPos += 8;
          }
          if (compressedBytes === 0xffffffff && fieldPos + 8 <= extraPos + 4 + dataSize) {
            compressedBytes = Number(buf.readBigUInt64LE(fieldPos));
          }
          break;
        }
        extraPos += 4 + dataSize;
      }
    }

    const isDirectory =
      name.endsWith("/") ||
      name.endsWith("\\") ||
      ((externalAttrs & 0x10) !== 0 && uncompressedBytes === 0);

    entries.push({
      name,
      uncompressedBytes,
      compressedBytes,
      crc32: crc32Num.toString(16).padStart(8, "0"),
      isDirectory,
    });

    offset = recordEnd;
  }

  return entries;
}

/**
 * List entries inside a ZIP-compatible archive (.zip, .apk, .jar, .aab) by reading
 * its Central Directory directly in Node.js without extracting or spawning a shell.
 */
export async function listArchiveEntries(
  archivePath: string,
  options: { filter?: string; maxEntries?: number } = {}
): Promise<ArchiveListResult> {
  const configManager = ConfigManager.getInstance();
  const pathCheck = configManager.checkPathAccess(archivePath, "read");
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const resolved = path.resolve(archivePath);
  if (!existsSync(resolved)) {
    throw new Error(`Archive not found: ${archivePath}`);
  }

  const stat = await fs.stat(resolved);
  if (stat.isDirectory()) {
    throw new Error(`Target path is a directory, not an archive file: ${archivePath}`);
  }

  const fileSize = stat.size;
  if (fileSize < 22) {
    throw new Error(`Invalid or corrupt ZIP archive (file too small): ${archivePath}`);
  }

  const handle = await fs.open(resolved, "r");
  let allEntries: ArchiveListEntry[];
  try {
    const tailLen = Math.min(fileSize, 22 + 65535);
    const tailStart = fileSize - tailLen;
    const tailBuf = Buffer.alloc(tailLen);
    await handle.read(tailBuf, 0, tailLen, tailStart);

    let eocdRelOffset = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === EOCD_SIGNATURE) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (tailStart + i + 22 + commentLen === fileSize) {
          eocdRelOffset = i;
          break;
        }
        if (eocdRelOffset === -1) {
          eocdRelOffset = i;
        }
      }
    }

    if (eocdRelOffset === -1) {
      throw new Error(`Invalid or corrupt ZIP archive (EOCD record not found): ${archivePath}`);
    }

    const eocdFileOffset = tailStart + eocdRelOffset;
    let totalEntriesCount = tailBuf.readUInt16LE(eocdRelOffset + 10);
    let cdSize = tailBuf.readUInt32LE(eocdRelOffset + 12);
    let cdOffset = tailBuf.readUInt32LE(eocdRelOffset + 16);

    if (
      (totalEntriesCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) &&
      eocdFileOffset >= 20
    ) {
      const locatorBuf = Buffer.alloc(20);
      await handle.read(locatorBuf, 0, 20, eocdFileOffset - 20);
      if (locatorBuf.readUInt32LE(0) === ZIP64_EOCD_LOCATOR_SIGNATURE) {
        const zip64EocdOffset = Number(locatorBuf.readBigUInt64LE(8));
        if (zip64EocdOffset >= 0 && zip64EocdOffset + 56 <= fileSize) {
          const z64Buf = Buffer.alloc(56);
          await handle.read(z64Buf, 0, 56, zip64EocdOffset);
          if (z64Buf.readUInt32LE(0) === ZIP64_EOCD_SIGNATURE) {
            totalEntriesCount = Number(z64Buf.readBigUInt64LE(32));
            cdSize = Number(z64Buf.readBigUInt64LE(40));
            cdOffset = Number(z64Buf.readBigUInt64LE(48));
          }
        }
      }
    }

    if (cdOffset < 0 || cdSize < 0 || cdOffset + cdSize > fileSize) {
      throw new Error(`Invalid or corrupt ZIP central directory bounds: ${archivePath}`);
    }

    if (cdSize === 0) {
      allEntries = [];
    } else {
      const cdBuf = Buffer.alloc(cdSize);
      const { bytesRead } = await handle.read(cdBuf, 0, cdSize, cdOffset);
      allEntries = parseZipCentralDirectory(
        cdBuf.subarray(0, bytesRead),
        totalEntriesCount > 0 ? totalEntriesCount : undefined
      );
    }
  } finally {
    await handle.close();
  }

  const filterNeedle =
    typeof options.filter === "string" && options.filter.length > 0
      ? options.filter.toLowerCase()
      : null;

  const matched = filterNeedle
    ? allEntries.filter((entry) => entry.name.toLowerCase().includes(filterNeedle))
    : allEntries;

  const maxEntries = Math.min(
    Math.max(1, Math.floor(options.maxEntries ?? 500)),
    2000
  );
  const sliced = matched.slice(0, maxEntries);

  return {
    archivePath: resolved,
    totalEntries: allEntries.length,
    matchedEntries: matched.length,
    returnedEntries: sliced.length,
    truncated: matched.length > sliced.length,
    entries: sliced,
  };
}

/**
 * Read the last N lines of a file with line numbers
 */
export async function tailFileContent(
  filePath: string,
  linesCount = 50
): Promise<FileTailResult> {
  const configManager = ConfigManager.getInstance();
  const pathCheck = configManager.checkPathAccess(filePath, "read");
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const resolved = path.resolve(filePath);
  if (!existsSync(resolved)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const stats = statSync(resolved);
  if (stats.isDirectory()) {
    throw new Error(`Target path is a directory, not a file: ${filePath}`);
  }

  const config = configManager.getConfig();
  const maxLimit = config.fileReadLineLimit || 2000;
  const count = Math.min(Math.max(1, linesCount), maxLimit);

  // For very large files (> 512KB), read only the tail chunk
  const CHUNK_SIZE = 512 * 1024;
  let rawText = "";
  if (stats.size > CHUNK_SIZE) {
    const handle = await fs.open(resolved, "r");
    try {
      const buffer = Buffer.alloc(CHUNK_SIZE);
      const position = stats.size - CHUNK_SIZE;
      const { bytesRead } = await handle.read(buffer, 0, CHUNK_SIZE, position);
      rawText = buffer.subarray(0, bytesRead).toString("utf-8");
    } finally {
      await handle.close();
    }
  } else {
    rawText = await fs.readFile(resolved, "utf-8");
  }

  const allLines = rawText.split(/\r?\n/);
  if (allLines.length > 1 && allLines[allLines.length - 1] === "") {
    allLines.pop();
  }

  const tailLines = allLines.slice(-count);
  const startIdx = Math.max(1, allLines.length - tailLines.length + 1);
  const content = tailLines
    .map((line, idx) => `${startIdx + idx}: ${line}`)
    .join("\n");

  return {
    filePath: resolved,
    totalLines: allLines.length,
    linesReturned: tailLines.length,
    content,
  };
}

/**
 * Compute cryptographic hash (SHA-256, MD5, SHA-1) of a file via streaming
 */
export async function hashFile(
  filePath: string,
  algorithm: "sha256" | "md5" | "sha1" = "sha256"
): Promise<FileHashResult> {
  const configManager = ConfigManager.getInstance();
  const pathCheck = configManager.checkPathAccess(filePath, "read");
  if (!pathCheck.allowed) {
    throw new Error(pathCheck.reason);
  }

  const resolved = path.resolve(filePath);
  if (!existsSync(resolved)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const stats = statSync(resolved);
  if (stats.isDirectory()) {
    throw new Error(`Target path is a directory, not a file: ${filePath}`);
  }

  const validAlgos = ["sha256", "md5", "sha1"] as const;
  if (!validAlgos.includes(algorithm as any)) {
    throw new Error(`Unsupported hash algorithm '${algorithm}'. Choose from: ${validAlgos.join(", ")}`);
  }

  const hash = await new Promise<string>((resolve, reject) => {
    const hasher = createHash(algorithm);
    const stream = createReadStream(resolved);
    stream.on("data", (chunk) => hasher.update(chunk));
    stream.on("end", () => resolve(hasher.digest("hex")));
    stream.on("error", (err) => reject(err));
  });

  const sizeBytes = stats.size;
  let sizeFormatted = `${sizeBytes} B`;
  if (sizeBytes >= 1024 * 1024) {
    sizeFormatted = `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
  } else if (sizeBytes >= 1024) {
    sizeFormatted = `${(sizeBytes / 1024).toFixed(2)} KB`;
  }

  return {
    filePath: resolved,
    algorithm,
    hash,
    sizeBytes,
    sizeFormatted,
  };
}

