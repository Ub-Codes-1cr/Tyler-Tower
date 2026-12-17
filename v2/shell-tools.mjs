// Tyler Tower v2 — Phase 8C Local Tools: shell, git, gh
// shell.exec is [X]: it is not a filesystem jail, so every command needs explicit owner
// approval; cwd is pinned to the allowed work folder and destructive verbs are refused.
// git/gh tools are read-only [R] and use fixed argv (no shell interpolation).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.mjs';
import { resolveSafePath } from './folder-guard.mjs';

export class ShellToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'ShellToolError';
    this.code = code;
  }
}

export const SHELL_TOOLS = {
  'shell.exec': { level: 'X', description: 'Run one shell command with cwd in the allowed work folder' },
  'git.status': { level: 'R', description: 'Read-only git status of the Tyler-Tower repo' },
  'git.log': { level: 'R', description: 'Read-only recent commits' },
  'git.diff': { level: 'R', description: 'Read-only uncommitted diff stat' },
  'gh.prList': { level: 'R', description: 'Read-only open pull requests via gh' },
  'gh.issueList': { level: 'R', description: 'Read-only open issues via gh' },
  'git.add': { level: 'W', description: 'Stage path(s) in the Tyler-Tower repo or a repo inside work/' },
  'git.commit': { level: 'W', description: 'Commit staged changes with a message (hooks run)' },
};

// Deletion is refused here on purpose: the owner's rule is "delete means Recycle Bin only",
// and shell has no Recycle Bin. Use the [X] fs.delete tool instead.
const DENY_PATTERNS = [
  /\brm\b/i,
  /\bdel\b/i,
  /\berase\b/i,
  /\brmdir\b/i,
  /\brd\s/i,
  /\bremove-item\b/i,
  /\bunlink\b/i,
  /\bformat\s/i,
  /\bdiskpart\b/i,
  /\bcipher\s+\/w/i,
  /\bgit\s+reset\s+--hard/i,
  /\bgit\s+clean\b/i,
  /\bgit\s+push\b.*--force/i,
  /\bgit\s+branch\s+-D\b/i,
  /\bdrop\s+table\b/i,
  /\bshutdown\b/i,
  /\brestart-computer\b/i,
  /\breg\s+delete\b/i,
  /\btaskkill\b/i,
];

const SHELL_TIMEOUT_MS = 15000;
const NET_TIMEOUT_MS = 20000;
const MAX_OUTPUT = 4000;
const MAX_BUFFER = 1024 * 1024;

export function isShellTool(tool) {
  return Object.hasOwn(SHELL_TOOLS, tool);
}

export function shellToolLevel(tool) {
  return SHELL_TOOLS[tool]?.level || null;
}

export function listShellTools() {
  return Object.entries(SHELL_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeShellInput(tool, input = {}) {
  if (tool === 'shell.exec') {
    const cmd = String(input?.command || '').trim();
    return cmd ? cmd.slice(0, 200) : '(no command)';
  }
  if (tool === 'git.log') return `last ${Number(input?.limit) || 15} commits`;
  if (tool === 'git.add') {
    const paths = Array.isArray(input?.paths) ? input.paths : [input?.pathspec ?? '.'];
    return `git add ${paths.map((p) => String(p)).join(' ').slice(0, 120)}`;
  }
  if (tool === 'git.commit') return `commit: ${String(input?.message || '(no message)').slice(0, 120)}`;
  return tool;
}

export function assertCommandAllowed(command) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new ShellToolError('Command is required (command)', 'INVALID_INPUT');
  if (cmd.length > 2000) throw new ShellToolError('Command is too long (max 2000 chars)', 'INVALID_INPUT');
  for (const re of DENY_PATTERNS) {
    if (re.test(cmd)) {
      throw new ShellToolError(`Refused destructive command (${re.source}) — use fs.delete or ask the owner`, 'DESTRUCTIVE_COMMAND_REFUSED');
    }
  }
  return cmd;
}

function toRel(root, target) {
  const rel = path.relative(root, target);
  return rel === '' ? '.' : rel;
}

function resolveGitRepo(raw, allowedDir) {
  const s = String(raw || '').trim();
  const abs = s ? (path.isAbsolute(s) ? path.resolve(s) : path.resolve(allowedDir, s)) : ROOT;
  const relToWork = path.relative(path.resolve(allowedDir), abs);
  const inWork = !(relToWork.startsWith('..') || path.isAbsolute(relToWork));
  const isRoot = path.relative(ROOT, abs) === '';
  if (!inWork && !isRoot) {
    throw new ShellToolError(`repo must be the project root or inside the allowed folder: ${s}`, 'OUTSIDE_ALLOWED_FOLDER');
  }
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory() || !fs.existsSync(path.join(abs, '.git'))) {
    throw new ShellToolError(`not a git repository: ${s || '(project root)'}`, 'NOT_A_REPO');
  }
  return abs;
}

function validatedGitPaths(raw) {
  const list = Array.isArray(raw) ? raw : [raw === undefined || raw === null ? '.' : raw];
  const paths = list.map((p) => String(p).trim()).filter((p) => p !== '');
  if (!paths.length) paths.push('.');
  if (paths.length > 20) throw new ShellToolError('too many paths (max 20)', 'INVALID_INPUT');
  for (const p of paths) {
    if (p.length > 300) throw new ShellToolError('path is too long (max 300 chars)', 'INVALID_INPUT');
    if (/[\u0000-\u001F\u007F]/.test(p)) throw new ShellToolError('path contains control characters', 'INVALID_INPUT');
  }
  return paths;
}

function validatedCommitMessage(raw) {
  const msg = String(raw || '').trim();
  if (!msg) throw new ShellToolError('message is required (message)', 'INVALID_INPUT');
  if (msg.length > 500) throw new ShellToolError('message is too long (max 500 chars)', 'INVALID_INPUT');
  if (/[\u0000-\u001F\u007F]/.test(msg)) throw new ShellToolError('message must be a single line without control characters', 'INVALID_INPUT');
  return msg;
}

// Queue-time checks: refuse a bad command or cwd before it can sit in Approvals.
export function preflightShellTool(tool, input, allowedDir) {
  if (!isShellTool(tool)) throw new ShellToolError(`Unknown shell tool: ${tool}`, 'UNKNOWN_TOOL');
  if (tool === 'shell.exec') {
    assertCommandAllowed(input?.command);
    resolveSafePath(allowedDir, input?.cwd || '.');
  }
  if (tool === 'git.add') {
    resolveGitRepo(input?.repo, allowedDir);
    validatedGitPaths(input?.paths !== undefined ? input.paths : input?.pathspec);
  }
  if (tool === 'git.commit') {
    resolveGitRepo(input?.repo, allowedDir);
    validatedCommitMessage(input?.message);
  }
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/)[0] || '';
}

function runFixed(bin, args, { timeout = NET_TIMEOUT_MS } = {}) {
  const r = spawnSync(bin, args, {
    cwd: ROOT,
    timeout,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: MAX_BUFFER,
  });
  if (r.error && (r.error.code === 'ENOENT' || r.error.code === 'EACCES')) {
    return { status: 'unavailable', result: `${bin} is not available on PATH` };
  }
  if (r.error && r.error.code === 'ETIMEDOUT') {
    return { status: 'error', result: `${bin} timed out after ${Math.round(timeout / 1000)}s` };
  }
  if (r.error) return { status: 'error', result: r.error.message };
  const stdout = String(r.stdout || '').slice(0, MAX_OUTPUT);
  const stderr = String(r.stderr || '').slice(0, MAX_OUTPUT);
  const exitCode = r.status;
  return {
    status: exitCode === 0 ? 'ok' : 'error',
    result: exitCode === 0 ? '' : `exit ${exitCode} · ${firstLine(stderr).slice(0, 200)}`,
    data: { exitCode, stdout, stderr },
  };
}

export function runShellTool({ allowedDir, tool, input = {} }) {
  if (!isShellTool(tool)) throw new ShellToolError(`Unknown shell tool: ${tool}`, 'UNKNOWN_TOOL');

  switch (tool) {
    case 'shell.exec': {
      const command = assertCommandAllowed(input.command);
      const cwd = resolveSafePath(allowedDir, input.cwd || '.');
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        throw new ShellToolError(`cwd is not a folder: ${cwd}`, 'NOT_A_FOLDER');
      }
      const r = spawnSync(command, {
        shell: true,
        cwd,
        timeout: SHELL_TIMEOUT_MS,
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: MAX_BUFFER,
      });
      if (r.error && r.error.code === 'ETIMEDOUT') {
        return {
          status: 'error',
          result: `Timed out after ${Math.round(SHELL_TIMEOUT_MS / 1000)}s`,
          data: { exitCode: null, stdout: '', stderr: '', cwd: toRel(allowedDir, cwd) },
        };
      }
      if (r.error) return { status: 'error', result: r.error.message };
      const stdout = String(r.stdout || '').slice(0, MAX_OUTPUT);
      const stderr = String(r.stderr || '').slice(0, MAX_OUTPUT);
      const exitCode = r.status;
      const first = firstLine(exitCode === 0 ? stdout : stderr);
      return {
        status: exitCode === 0 ? 'ok' : 'error',
        result: `exit ${exitCode}${first ? ` · ${first.slice(0, 200)}` : ''}`,
        data: { exitCode, stdout, stderr, cwd: toRel(allowedDir, cwd) },
      };
    }

    case 'git.status': {
      const r = runFixed('git', ['-C', ROOT, '--no-pager', 'status', '--porcelain=v1', '-b']);
      if (r.status !== 'ok') return r;
      const lines = r.data.stdout.split(/\r?\n/).filter(Boolean);
      const changed = lines.filter((l) => !l.startsWith('##')).length;
      const branch = (lines.find((l) => l.startsWith('##')) || '').replace(/^##\s*/, '');
      return {
        status: 'ok',
        result: `${changed} changed path(s)${branch ? ` · ${branch.slice(0, 120)}` : ''}`,
        data: r.data,
      };
    }

    case 'git.log': {
      const limit = Math.min(50, Math.max(1, Number(input.limit) || 15));
      const r = runFixed('git', ['-C', ROOT, '--no-pager', 'log', '--oneline', '-n', String(limit)]);
      if (r.status !== 'ok') return r;
      const commits = r.data.stdout.split(/\r?\n/).filter(Boolean);
      return { status: 'ok', result: `${commits.length} commit(s)`, data: { ...r.data, commits } };
    }

    case 'git.diff': {
      const r = runFixed('git', ['-C', ROOT, '--no-pager', 'diff', '--stat']);
      if (r.status !== 'ok') return r;
      const stat = r.data.stdout.trim();
      const files = stat ? stat.split(/\r?\n/).length - 1 : 0;
      return {
        status: 'ok',
        result: stat ? `${files} file(s) changed (stat)` : 'No unstaged diff',
        data: r.data,
      };
    }

    case 'gh.prList': {
      const r = runFixed('gh', ['pr', 'list', '--limit', '20', '--json', 'number,title,state,url']);
      if (r.status !== 'ok') return r;
      let items = [];
      try { items = JSON.parse(r.data.stdout || '[]'); } catch {}
      return { status: 'ok', result: `${items.length} open pull request(s)`, data: { ...r.data, items } };
    }

    case 'gh.issueList': {
      const r = runFixed('gh', ['issue', 'list', '--limit', '20', '--json', 'number,title,state,url']);
      if (r.status !== 'ok') return r;
      let items = [];
      try { items = JSON.parse(r.data.stdout || '[]'); } catch {}
      return { status: 'ok', result: `${items.length} open issue(s)`, data: { ...r.data, items } };
    }

    case 'git.add': {
      const repo = resolveGitRepo(input.repo, allowedDir);
      const paths = validatedGitPaths(input.paths !== undefined ? input.paths : input.pathspec);
      const r = runFixed('git', ['-C', repo, 'add', '--', ...paths]);
      if (r.status !== 'ok') return r;
      const st = runFixed('git', ['-C', repo, '--no-pager', 'status', '--porcelain=v1']);
      const staged = st.status === 'ok'
        ? st.data.stdout.split(/\r?\n/).filter((l) => l && l[0] !== ' ' && l[0] !== '?').length
        : 0;
      return {
        status: 'ok',
        result: `staged ${paths.join(' ')} · ${staged} path(s) staged in ${repo === ROOT ? 'Tyler-Tower repo' : toRel(allowedDir, repo)}`,
        data: { ...r.data, staged, paths },
      };
    }

    case 'git.commit': {
      const repo = resolveGitRepo(input.repo, allowedDir);
      const message = validatedCommitMessage(input.message);
      const r = runFixed('git', ['-C', repo, 'commit', '-m', message], { timeout: SHELL_TIMEOUT_MS });
      if (r.status !== 'ok') return r;
      const head = runFixed('git', ['-C', repo, '--no-pager', 'log', '--oneline', '-n', '1']);
      const line = head.status === 'ok' ? head.data.stdout.trim() : '';
      return {
        status: 'ok',
        result: `committed in ${repo === ROOT ? 'Tyler-Tower repo' : toRel(allowedDir, repo)} · ${line.slice(0, 120)}`,
        data: { ...r.data, commit: line.slice(0, 120) },
      };
    }

    default:
      throw new ShellToolError(`Unknown shell tool: ${tool}`, 'UNKNOWN_TOOL');
  }
}
