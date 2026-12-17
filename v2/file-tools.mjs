// Tyler Tower v2 — Phase 8B File Tools (items 21–30)
// Every tool resolves paths through folder-guard.mjs and is sandboxed to the allowed work folder.
// Approval levels: [R] runs immediately · [W] create/append/move/copy · [X] delete → Recycle Bin.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ensureAllowedWorkDir, FolderGuardError, resolveSafePath } from './folder-guard.mjs';

export class FileToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'FileToolError';
    this.code = code;
  }
}

export const FILE_TOOLS = {
  'fs.list': { item: 21, level: 'R', description: 'List a directory inside the allowed folder' },
  'fs.stat': { item: 22, level: 'R', description: 'Size, type and modified time of a path' },
  'fs.read': { item: 23, level: 'R', description: 'Read a UTF-8 text file' },
  'fs.search': { item: 24, level: 'R', description: 'Search text across files in the allowed folder' },
  'fs.mkdir': { item: 25, level: 'W', description: 'Create a directory' },
  'fs.write': { item: 26, level: 'W', description: 'Create or overwrite a text file' },
  'fs.append': { item: 27, level: 'W', description: 'Append text to an existing file' },
  'fs.move': { item: 28, level: 'W', description: 'Move or rename a file' },
  'fs.copy': { item: 29, level: 'W', description: 'Copy a file' },
  'fs.delete': { item: 30, level: 'X', description: 'Move a file or directory to the Recycle Bin (never permanent)' },
};

function moveToRecycleBin(absPath) {
  if (process.platform !== 'win32') {
    throw new FileToolError('Recycle Bin is Windows-only; delete refused, nothing removed', 'RECYCLE_BIN_UNAVAILABLE');
  }
  const isDir = fs.statSync(absPath).isDirectory();
  const method = isDir ? 'DeleteDirectory' : 'DeleteFile';
  const psPath = absPath.replace(/'/g, "''");
  const script = [
    'Add-Type -AssemblyName Microsoft.VisualBasic',
    `[Microsoft.VisualBasic.FileIO.FileSystem]::${method}('${psPath}', 'OnlyErrorDialogs', 'SendToRecycleBin')`,
  ].join('; ');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 1024 * 1024,
  });
  if (r.error) {
    throw new FileToolError(`Recycle Bin unavailable: ${r.error.message} — nothing removed`, 'RECYCLE_BIN_UNAVAILABLE');
  }
  if (r.status !== 0) {
    const msg = String(r.stderr || r.stdout || 'unknown PowerShell failure').trim().split(/\r?\n/)[0];
    throw new FileToolError(`Recycle Bin refused the delete (${msg || `exit ${r.status}`}) — nothing removed`, 'RECYCLE_BIN_REFUSED');
  }
  return isDir;
}

const MAX_LIST_ENTRIES = 1000;
const MAX_READ_CHARS = 20000;
const MAX_SEARCH_MATCHES = 200;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_FILE_BYTES = 1024 * 1024;
const SEARCH_SKIP_DIRS = new Set(['node_modules', '.git']);

export function isFileTool(tool) {
  return Object.hasOwn(FILE_TOOLS, tool);
}

export function fileToolLevel(tool) {
  return FILE_TOOLS[tool]?.level || null;
}

export function listFileTools() {
  return Object.entries(FILE_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeToolInput(tool, input = {}) {
  const parts = [];
  if (typeof input.path === 'string' && input.path.trim()) parts.push(input.path.trim());
  if (typeof input.to === 'string' && input.to.trim()) parts.push(`→ ${input.to.trim()}`);
  if (typeof input.query === 'string' && input.query.trim()) parts.push(`"${input.query.trim().slice(0, 80)}"`);
  return parts.join(' ') || JSON.stringify(input).slice(0, 200);
}

function requirePath(input, key, label) {
  const value = input?.[key];
  if (typeof value !== 'string' || !value.trim()) {
    throw new FileToolError(`${label} is required`, 'INVALID_PATH');
  }
  return value.trim();
}

function toRel(realRoot, target) {
  const rel = path.relative(realRoot, target);
  return rel === '' ? '.' : rel;
}

function resolveSource(tool, input, allowedDir) {
  if (tool === 'fs.list' || tool === 'fs.search') {
    return resolveSafePath(allowedDir, input?.path || '.');
  }
  return resolveSafePath(allowedDir, requirePath(input, 'path', 'Path'));
}

function resolveDestination(input, allowedDir) {
  return resolveSafePath(allowedDir, requirePath(input, 'to', 'Destination (to)'));
}

function ensureSourceExists(safePath, label = 'Path') {
  if (!fs.existsSync(safePath)) {
    return { status: 'not_found', result: `${label} not found: ${path.basename(safePath) || safePath}` };
  }
  return null;
}

function ensureParentDir(safePath) {
  const parent = path.dirname(safePath);
  if (!fs.existsSync(parent)) {
    throw new FileToolError(`Parent folder does not exist: ${parent}`, 'PARENT_NOT_FOUND');
  }
  if (!fs.statSync(parent).isDirectory()) {
    throw new FileToolError(`Parent path is not a folder: ${parent}`, 'PARENT_NOT_FOLDER');
  }
}

// Resolves every path a tool touches without running it: used to refuse outside-folder
// requests at approval-queue time instead of letting them sit in Approvals.
export function resolveToolPaths(tool, input, allowedDir) {
  const resolved = { safePath: resolveSource(tool, input, allowedDir) };
  if (tool === 'fs.move' || tool === 'fs.copy') {
    resolved.safeTo = resolveDestination(input, allowedDir);
  }
  return resolved;
}

export function runFileTool({ allowedDir, tool, input = {} }) {
  if (!isFileTool(tool)) {
    throw new FileToolError(`Unknown file tool: ${tool}`, 'UNKNOWN_TOOL');
  }
  const realRoot = ensureAllowedWorkDir(allowedDir);
  const { safePath, safeTo } = resolveToolPaths(tool, input, allowedDir);
  const rel = toRel(realRoot, safePath);

  switch (tool) {
    case 'fs.list': {
      if (!fs.existsSync(safePath)) return { status: 'not_found', result: `Folder not found: ${rel}` };
      if (!fs.statSync(safePath).isDirectory()) {
        throw new FileToolError(`Not a folder: ${rel}`, 'NOT_A_FOLDER');
      }
      const limit = Math.min(MAX_LIST_ENTRIES, Math.max(1, Number(input.limit) || 200));
      const entries = fs.readdirSync(safePath, { withFileTypes: true })
        .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
        .slice(0, limit)
        .map((ent) => {
          const type = ent.isDirectory() ? 'directory' : ent.isSymbolicLink() ? 'symlink' : ent.isFile() ? 'file' : 'other';
          let size = null;
          if (type === 'file') {
            try { size = fs.statSync(path.join(safePath, ent.name)).size; } catch {}
          }
          return { name: ent.name, type, size };
        });
      return {
        status: 'ok',
        result: `Listed ${entries.length} entries in ${rel}`,
        data: { path: rel, entries },
      };
    }

    case 'fs.stat': {
      const missing = ensureSourceExists(safePath);
      if (missing) return missing;
      const st = fs.statSync(safePath);
      const type = st.isDirectory() ? 'directory' : st.isFile() ? 'file' : 'other';
      return {
        status: 'ok',
        result: `${type} · ${st.size} bytes · modified ${st.mtime.toISOString()}`,
        data: { path: rel, stat: { type, size: st.size, mtime: st.mtime.toISOString(), mode: st.mode } },
      };
    }

    case 'fs.read': {
      const missing = ensureSourceExists(safePath, 'File');
      if (missing) return missing;
      if (fs.statSync(safePath).isDirectory()) {
        throw new FileToolError(`Path is a folder: ${rel}`, 'IS_A_FOLDER');
      }
      const limit = Math.min(MAX_READ_CHARS, Math.max(1, Number(input.limit) || 4000));
      const content = fs.readFileSync(safePath, 'utf8').slice(0, limit);
      return {
        status: 'ok',
        result: `Read ${content.length} chars`,
        data: { path: rel, content },
      };
    }

    case 'fs.search': {
      if (!fs.existsSync(safePath)) return { status: 'not_found', result: `Folder not found: ${rel}` };
      if (!fs.statSync(safePath).isDirectory()) {
        throw new FileToolError(`Search start must be a folder: ${rel}`, 'NOT_A_FOLDER');
      }
      const query = requirePath(input, 'query', 'Search query (query)');
      const recursive = input.recursive !== false;
      const caseSensitive = input.caseSensitive === true;
      const needle = caseSensitive ? query : query.toLowerCase();
      const matches = [];
      const stack = [safePath];
      let scanned = 0;

      while (stack.length && scanned < MAX_SEARCH_FILES && matches.length < MAX_SEARCH_MATCHES) {
        const dir = stack.pop();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        for (const ent of entries) {
          if (ent.isSymbolicLink()) continue;
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) {
            if (recursive && !SEARCH_SKIP_DIRS.has(ent.name)) stack.push(full);
            continue;
          }
          if (!ent.isFile()) continue;
          let st;
          try { st = fs.statSync(full); } catch { continue; }
          if (st.size > MAX_SEARCH_FILE_BYTES) continue;
          scanned++;
          let text;
          try { text = fs.readFileSync(full, 'utf8'); } catch { continue; }
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const hay = caseSensitive ? lines[i] : lines[i].toLowerCase();
            if (hay.includes(needle)) {
              matches.push({ path: toRel(realRoot, full), line: i + 1, text: lines[i].slice(0, 240) });
              if (matches.length >= MAX_SEARCH_MATCHES) break;
            }
          }
          if (matches.length >= MAX_SEARCH_MATCHES) break;
        }
      }
      return {
        status: 'ok',
        result: `Found ${matches.length} matches for "${query.slice(0, 80)}" across ${scanned} files`,
        data: { path: rel, query, scanned, matches },
      };
    }

    case 'fs.mkdir': {
      if (safePath === realRoot) {
        throw new FileToolError('Allowed work folder already exists', 'FOLDER_EXISTS');
      }
      if (fs.existsSync(safePath)) {
        if (fs.statSync(safePath).isDirectory()) {
          return { status: 'ok', result: `Folder already exists: ${rel}`, data: { path: rel } };
        }
        throw new FileToolError(`Path exists and is not a folder: ${rel}`, 'NOT_A_FOLDER');
      }
      fs.mkdirSync(safePath, { recursive: input.recursive !== false });
      return { status: 'ok', result: `Created folder ${rel}`, data: { path: rel } };
    }

    case 'fs.write': {
      if (fs.existsSync(safePath) && fs.statSync(safePath).isDirectory()) {
        throw new FileToolError(`Path is a folder: ${rel}`, 'IS_A_FOLDER');
      }
      ensureParentDir(safePath);
      const content = input.content == null ? '' : String(input.content);
      fs.writeFileSync(safePath, content, 'utf8');
      return { status: 'ok', result: `Wrote ${content.length} chars to ${rel}`, data: { path: rel, bytes: Buffer.byteLength(content) } };
    }

    case 'fs.append': {
      const missing = ensureSourceExists(safePath, 'File');
      if (missing) return missing;
      if (fs.statSync(safePath).isDirectory()) {
        throw new FileToolError(`Path is a folder: ${rel}`, 'IS_A_FOLDER');
      }
      const content = input.content == null ? '' : String(input.content);
      fs.appendFileSync(safePath, content, 'utf8');
      return { status: 'ok', result: `Appended ${content.length} chars to ${rel}`, data: { path: rel, bytes: Buffer.byteLength(content) } };
    }

    case 'fs.move': {
      const missing = ensureSourceExists(safePath, 'Source');
      if (missing) return missing;
      if (safePath === safeTo) {
        throw new FileToolError('Source and destination are the same path', 'SAME_PATH');
      }
      ensureParentDir(safeTo);
      let overwritten = false;
      if (fs.existsSync(safeTo)) {
        if (input.overwrite !== true) {
          throw new FileToolError(`Destination already exists: ${toRel(realRoot, safeTo)}`, 'DESTINATION_EXISTS');
        }
        // Deletion rule: the replaced destination goes to the Recycle Bin, never rm.
        moveToRecycleBin(safeTo);
        overwritten = true;
      }
      try {
        fs.renameSync(safePath, safeTo);
      } catch (err) {
        if (err.code !== 'EXDEV') throw err;
        fs.cpSync(safePath, safeTo, { recursive: true });
        try {
          moveToRecycleBin(safePath);
        } catch (recycleErr) {
          throw new FileToolError(`Copied ${rel} to ${toRel(realRoot, safeTo)}, but the source could not be recycled (${recycleErr.message}) — both copies remain`, recycleErr.code || 'RECYCLE_BIN_UNAVAILABLE');
        }
      }
      return {
        status: 'ok',
        result: `Moved ${rel} → ${toRel(realRoot, safeTo)}${overwritten ? ' · previous destination moved to Recycle Bin' : ''}`,
        data: { from: rel, to: toRel(realRoot, safeTo), overwritten },
      };
    }

    case 'fs.copy': {
      const missing = ensureSourceExists(safePath, 'Source');
      if (missing) return missing;
      if (fs.statSync(safePath).isDirectory()) {
        throw new FileToolError('Directory copy is not supported (copy files individually)', 'IS_A_FOLDER');
      }
      if (safePath === safeTo) {
        throw new FileToolError('Source and destination are the same path', 'SAME_PATH');
      }
      ensureParentDir(safeTo);
      if (fs.existsSync(safeTo)) {
        if (input.overwrite !== true) {
          throw new FileToolError(`Destination already exists: ${toRel(realRoot, safeTo)}`, 'DESTINATION_EXISTS');
        }
      }
      fs.copyFileSync(safePath, safeTo);
      return { status: 'ok', result: `Copied ${rel} → ${toRel(realRoot, safeTo)}`, data: { from: rel, to: toRel(realRoot, safeTo) } };
    }

    case 'fs.delete': {
      if (safePath === realRoot) {
        throw new FileToolError('Refusing to delete the allowed work folder root', 'ROOT_DELETE_REFUSED');
      }
      const missing = ensureSourceExists(safePath);
      if (missing) return missing;
      const isDir = moveToRecycleBin(safePath);
      return {
        status: 'ok',
        result: `Moved to Recycle Bin: ${rel} (${isDir ? 'directory' : 'file'}) — recoverable, nothing permanent`,
        data: { path: rel, type: isDir ? 'directory' : 'file', recycled: true },
      };
    }

    default:
      throw new FileToolError(`Unknown file tool: ${tool}`, 'UNKNOWN_TOOL');
  }
}

export { FolderGuardError };
