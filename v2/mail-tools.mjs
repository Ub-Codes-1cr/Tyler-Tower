// Tyler Tower v2 — Phase 8H mail tools (local drafts only).
// Gmail inbox, threads, invoices and sending are BLOCKED until the owner reconnects Google.
// mail.draft [W] writes one RFC822 .eml into work/outbox/; mail.outbox [R] lists those drafts.
// Nothing is ever sent — sending does not exist in this codebase.
import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './folder-guard.mjs';

export class MailToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'MailToolError';
    this.code = code;
  }
}

export const MAIL_TOOLS = {
  'mail.draft': { level: 'W', description: 'Write an .eml draft into work/outbox (nothing is sent)' },
  'mail.outbox': { level: 'R', description: 'List local .eml drafts (Gmail inbox BLOCKED)' },
};

const OUTBOX = 'outbox';
const EMAIL_RE = /^[^\s@<>()[\]\\,;:]+@[^\s@<>()[\]\\,;:]+\.[^\s@<>()[\]\\,;:]+$/;

export function isMailTool(tool) {
  return Object.hasOwn(MAIL_TOOLS, tool);
}

export function mailToolLevel(tool) {
  return MAIL_TOOLS[tool]?.level || null;
}

export function listMailTools() {
  return Object.entries(MAIL_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeMailInput(tool, input = {}) {
  if (tool === 'mail.draft') {
    return `to ${String(input?.to || '(none)').slice(0, 120)} · ${String(input?.subject || '(no subject)').slice(0, 100)}`;
  }
  return tool;
}

function oneAddress(raw, field) {
  const s = String(raw || '').trim();
  if (!s) throw new MailToolError(`${field} is required`, 'INVALID_INPUT');
  if (/[\r\n\u0000]/.test(s)) throw new MailToolError(`${field} contains control characters`, 'INVALID_INPUT');
  if (s.length > 320) throw new MailToolError(`${field} is too long (max 320 chars)`, 'INVALID_INPUT');
  if (!EMAIL_RE.test(s)) throw new MailToolError(`${field} is not a valid email address`, 'INVALID_ADDRESS');
  return s;
}

function addressList(raw, field) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/[\r\n\u0000]/.test(s)) throw new MailToolError(`${field} contains control characters`, 'INVALID_INPUT');
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.length > 10) throw new MailToolError(`${field} has too many addresses (max 10)`, 'INVALID_INPUT');
  for (const p of parts) {
    if (!EMAIL_RE.test(p)) throw new MailToolError(`${field} has an invalid address: ${p.slice(0, 120)}`, 'INVALID_ADDRESS');
  }
  return parts.join(', ');
}

function validatedDraft(input) {
  const to = oneAddress(input?.to, 'to');
  const cc = addressList(input?.cc, 'cc');
  const subject = String(input?.subject || '').trim();
  if (!subject) throw new MailToolError('subject is required', 'INVALID_INPUT');
  if (subject.length > 300) throw new MailToolError('subject is too long (max 300 chars)', 'INVALID_INPUT');
  if (/[\r\n\u0000]/.test(subject)) throw new MailToolError('subject contains control characters (header injection)', 'INVALID_INPUT');
  const body = String(input?.body ?? '');
  if (!body.trim()) throw new MailToolError('body is required', 'INVALID_INPUT');
  if (body.length > 20000) throw new MailToolError('body is too long (max 20000 chars)', 'INVALID_INPUT');
  if (body.includes('\u0000')) throw new MailToolError('body contains a null byte', 'INVALID_INPUT');
  return { to, cc, subject, body };
}

export function preflightMailTool(tool, input) {
  if (!isMailTool(tool)) throw new MailToolError(`Unknown mail tool: ${tool}`, 'UNKNOWN_TOOL');
  if (tool === 'mail.draft') validatedDraft(input);
}

function encodeSubject(subject) {
  if (/^[\x20-\x7E]*$/.test(subject)) return subject;
  return `=?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;
}

function rfc2822Date(now = new Date()) {
  return now.toUTCString().replace('GMT', '+0000');
}

function slugify(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'draft';
}

function buildEml({ to, cc, subject, body }) {
  const headers = [
    `Date: ${rfc2822Date()}`,
    `To: ${to}`,
  ];
  if (cc) headers.push(`Cc: ${cc}`);
  headers.push(
    `Subject: ${encodeSubject(subject)}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
  );
  return `${headers.join('\r\n')}\r\n\r\n${body.replace(/\r\n|\r/g, '\n').replace(/\n/g, '\r\n')}\r\n`;
}

function readHeaders(text) {
  const head = String(text).split(/\r?\n\r?\n/)[0] || '';
  const get = (name) => {
    const m = head.match(new RegExp(`^${name}:\\s*(.+)$`, 'im'));
    return m ? m[1].trim() : '';
  };
  let subject = get('Subject');
  const enc = subject.match(/^=\?UTF-8\?B\?(.+)\?=$/i);
  if (enc) {
    try { subject = Buffer.from(enc[1], 'base64').toString('utf8'); } catch {}
  }
  return { to: get('To'), subject, date: get('Date') };
}

export function runMailTool({ allowedDir, tool, input = {} }) {
  if (!isMailTool(tool)) throw new MailToolError(`Unknown mail tool: ${tool}`, 'UNKNOWN_TOOL');

  if (tool === 'mail.draft') {
    const draft = validatedDraft(input);
    const dirAbs = resolveSafePath(allowedDir, OUTBOX);
    fs.mkdirSync(dirAbs, { recursive: true });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
    const name = `draft-${stamp}-${slugify(draft.subject)}.eml`;
    const abs = resolveSafePath(allowedDir, path.join(OUTBOX, name));
    fs.writeFileSync(abs, buildEml(draft), 'utf8');
    return {
      status: 'ok',
      result: `${path.relative(allowedDir, abs)} · to ${draft.to} · DRAFT — nothing was sent (Gmail send BLOCKED)`,
      data: { path: path.relative(allowedDir, abs), to: draft.to, subject: draft.subject },
    };
  }

  // mail.outbox
  const dirAbs = resolveSafePath(allowedDir, OUTBOX);
  if (!fs.existsSync(dirAbs)) {
    return { status: 'ok', result: '0 draft(s) in outbox — nothing sent (Gmail inbox BLOCKED)', data: { drafts: [] } };
  }
  const files = fs.readdirSync(dirAbs).filter((f) => f.toLowerCase().endsWith('.eml'));
  const drafts = files.map((f) => {
    const abs = path.join(dirAbs, f);
    let headers = { to: '', subject: '', date: '' };
    try { headers = readHeaders(fs.readFileSync(abs, 'utf8')); } catch {}
    return { file: f, ...headers, modified: fs.statSync(abs).mtime.toISOString() };
  }).sort((a, b) => b.modified.localeCompare(a.modified)).slice(0, 50);
  return {
    status: 'ok',
    result: `${drafts.length} draft(s) in outbox — nothing sent (Gmail inbox BLOCKED until reconnect)`,
    data: { drafts },
  };
}
