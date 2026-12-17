// Tyler Tower v2 — Phase 8A Folder Guard
// Resolves every path against the single allowed folder; rejects outside paths, "..", and symlink escapes.
import fs from 'node:fs';
import path from 'node:path';

export class FolderGuardError extends Error {
  constructor(message, code = 'OUTSIDE_ALLOWED_FOLDER') {
    super(message);
    this.name = 'FolderGuardError';
    this.code = code;
  }
}

export function ensureAllowedWorkDir(allowedDir) {
  fs.mkdirSync(allowedDir, { recursive: true });
  const sample = path.join(allowedDir, 'welcome.txt');
  if (!fs.existsSync(sample)) {
    fs.writeFileSync(sample, 'Tyler Tower local work folder (Phase 8A).\n', 'utf8');
  }
  return fs.realpathSync(allowedDir);
}

export function resolveSafePath(allowedDir, targetPath) {
  if (!targetPath || typeof targetPath !== 'string') {
    throw new FolderGuardError('Path is required', 'INVALID_PATH');
  }
  if (targetPath.includes('\0')) {
    throw new FolderGuardError('Null byte in path rejected', 'INVALID_PATH');
  }
  const realRoot = ensureAllowedWorkDir(allowedDir);
  const candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realRoot, targetPath);

  const relCandidate = path.relative(realRoot, candidate);
  if (relCandidate.startsWith('..') || path.isAbsolute(relCandidate)) {
    throw new FolderGuardError(`Refused path outside allowed folder: ${targetPath}`);
  }

  // Symlink escape protection: check realpath of existing target or nearest existing ancestor
  let probe = candidate;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    const relReal = path.relative(realRoot, realProbe);
    if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new FolderGuardError(`Refused symlink escape outside allowed folder: ${targetPath}`, 'SYMLINK_ESCAPE');
    }
  }

  return candidate;
}
