// Tyler Tower v2 — Phase 8E YouTube research tools
// yt.meta is [R]: read video metadata with yt-dlp, no download.
// yt.transcript is [W]: captions first; if none, local Whisper (cached small model).
// Audio/subtitle scratch goes to a temp folder inside work/, then moves to the trash
// folder after use — nothing is ever deleted.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveSafePath } from './folder-guard.mjs';

export class ResearchToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'ResearchToolError';
    this.code = code;
  }
}

export const RESEARCH_TOOLS = {
  'yt.meta': { level: 'R', description: 'YouTube video metadata via yt-dlp (no download)' },
  'yt.transcript': { level: 'W', description: 'YouTube transcript: captions first, local Whisper fallback' },
  'yt.job': { level: 'R', description: 'Status of an async approved job (yt.transcript runs in the background)' },
};

const META_TIMEOUT_MS = 60000;
const SUBS_TIMEOUT_MS = 120000;
const AUDIO_TIMEOUT_MS = 180000;
const WHISPER_TIMEOUT_MS = 900000;
const MAX_WHISPER_SECONDS = 900;
const MAX_BUFFER = 8 * 1024 * 1024;

export function isResearchTool(tool) {
  return Object.hasOwn(RESEARCH_TOOLS, tool);
}

export function researchToolLevel(tool) {
  return RESEARCH_TOOLS[tool]?.level || null;
}

export function listResearchTools() {
  return Object.entries(RESEARCH_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeResearchInput(tool, input = {}) {
  if (tool === 'yt.job') return `job ${String(input?.id || '').trim() || '(latest)'}`;
  const url = String(input?.url || '').trim();
  if (tool === 'yt.transcript') return `${url || '(no url)'} → ${input?.path || 'research/<id>.md'}`;
  return url ? url.slice(0, 200) : '(no url)';
}

// Phase 8E is scoped to single YouTube videos; playlists and channels are refused.
export function validateYouTubeUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new ResearchToolError('URL is required (url)', 'INVALID_URL');
  let u;
  try { u = new URL(s); } catch { throw new ResearchToolError(`Invalid URL: ${s.slice(0, 120)}`, 'INVALID_URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new ResearchToolError('Only http/https URLs are allowed', 'INVALID_URL');
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (!['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(host)) {
    throw new ResearchToolError('Only YouTube URLs are supported by yt.meta / yt.transcript', 'INVALID_URL');
  }
  const idOk = (id) => /^[A-Za-z0-9_-]{6,20}$/.test(id);
  if (host === 'youtu.be') {
    if (!idOk(u.pathname.split('/')[1] || '')) throw new ResearchToolError('Missing YouTube video id', 'INVALID_URL');
  } else {
    const v = u.searchParams.get('v') || '';
    const m = u.pathname.match(/^\/(shorts|live|embed)\/([A-Za-z0-9_-]{6,20})/);
    if (!idOk(v) && !m) {
      throw new ResearchToolError('Video URLs only (playlists, channels and search pages are not supported)', 'INVALID_URL');
    }
  }
  return u.toString();
}

export function preflightResearchTool(tool, input, allowedDir) {
  if (!isResearchTool(tool)) throw new ResearchToolError(`Unknown research tool: ${tool}`, 'UNKNOWN_TOOL');
  if (tool === 'yt.job') {
    const id = String(input?.id || '').trim();
    if (id && /[\u0000-\u001F\u007F]/.test(id)) throw new ResearchToolError('Job id contains control characters', 'INVALID_INPUT');
    return;
  }
  validateYouTubeUrl(input?.url);
  if (tool === 'yt.transcript' && input?.path) {
    const target = resolveSafePath(allowedDir, input.path);
    if (!target.toLowerCase().endsWith('.md')) throw new ResearchToolError('Transcript path must end in .md', 'INVALID_INPUT');
  }
}

function firstLine(text) {
  return String(text || '').trim().split(/\r?\n/)[0] || '';
}

// Async spawn: long jobs (audio download, Whisper) must not freeze the HTTP server,
// so yt.job polling keeps working while a transcript runs.
function spawnTool(bin, args, timeout) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    child.stdout.on('data', (d) => { if (stdout.length < MAX_BUFFER) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (stderr.length < MAX_BUFFER) stderr += d.toString(); });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ error, status: null, stdout, stderr });
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ error: timedOut ? Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) : null, status, stdout, stderr });
    });
  });
}

function unavailable(r, bin) {
  return Boolean(r.error && (r.error.code === 'ENOENT' || r.error.code === 'EACCES'))
    ? { status: 'unavailable', result: `${bin} is not available on PATH` }
    : null;
}

async function fetchMeta(url) {
  const r = await spawnTool('yt-dlp', ['--no-warnings', '--dump-single-json', '--skip-download', url], META_TIMEOUT_MS);
  const un = unavailable(r, 'yt-dlp');
  if (un) return { error: un };
  if (r.error && r.error.code === 'ETIMEDOUT') return { error: { status: 'error', result: `yt-dlp timed out after ${META_TIMEOUT_MS / 1000}s` } };
  if (r.error) return { error: { status: 'error', result: r.error.message } };
  if (r.status !== 0) return { error: { status: 'error', result: `yt-dlp exit ${r.status} · ${firstLine(r.stderr)}`.slice(0, 300) } };
  try {
    const info = JSON.parse(r.stdout);
    return { info };
  } catch {
    return { error: { status: 'error', result: 'yt-dlp returned unreadable JSON' } };
  }
}

function vttToText(vtt) {
  const lines = String(vtt || '').split(/\r?\n/);
  const out = [];
  for (let line of lines) {
    if (!line || line === 'WEBVTT') continue;
    if (/^\d+$/.test(line.trim())) continue;
    if (line.includes('-->')) continue;
    if (/^(NOTE|STYLE|REGION)\b/.test(line)) continue;
    line = line.replace(/<[^>]*>/g, '').trim();
    if (!line) continue;
    if (out[out.length - 1] !== line) out.push(line);
  }
  return out.join('\n');
}

function findLargest(dir, ext) {
  const found = [];
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const st = fs.statSync(p);
      if (st.isDirectory()) walk(p);
      else if (name.toLowerCase().endsWith(ext)) found.push({ p, size: st.size });
    }
  };
  walk(dir);
  found.sort((a, b) => b.size - a.size);
  return found[0]?.p || null;
}

// Guardrail 3: scratch files are moved to the trash folder, never deleted.
function moveToTrash(dir, trashDir, allowedDir) {
  try {
    if (!fs.existsSync(dir)) return;
    const rel = path.relative(allowedDir, dir);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return;
    const dest = path.join(trashDir, `${path.basename(dir)}-${Date.now()}`);
    fs.mkdirSync(trashDir, { recursive: true });
    fs.renameSync(dir, dest);
  } catch {
    // Leave the scratch folder in place rather than deleting anything.
  }
}

function transcriptFile({ info, text, source, allowedDir, outPathInput }) {
  const id = String(info.id || 'video').replace(/[^A-Za-z0-9_-]/g, '');
  const relOut = outPathInput || path.join('research', `${id}.md`);
  const absOut = resolveSafePath(allowedDir, relOut);
  if (!absOut.toLowerCase().endsWith('.md')) throw new ResearchToolError('Transcript path must end in .md', 'INVALID_INPUT');
  fs.mkdirSync(path.dirname(absOut), { recursive: true });
  const mins = Math.round((Number(info.duration) || 0) / 60);
  const body = [
    `# ${info.title || id}`,
    '',
    `- URL: ${info.webpage_url || `https://www.youtube.com/watch?v=${id}`}`,
    `- Channel: ${info.channel || info.uploader || 'unknown'}`,
    `- Duration: ~${mins} min`,
    `- Source: ${source}`,
    `- Generated: ${new Date().toISOString()}`,
    '',
    text.trim(),
    '',
  ].join('\n');
  fs.writeFileSync(absOut, body, 'utf8');
  return { rel: path.relative(allowedDir, absOut), chars: text.trim().length };
}

async function runTranscript({ allowedDir, trashDir, url, outPathInput }) {
  const meta = await fetchMeta(url);
  if (meta.error) return meta.error;
  const info = meta.info;
  const id = String(info.id || '').replace(/[^A-Za-z0-9_-]/g, '') || 'video';
  const tmpDir = path.join(allowedDir, 'research', `.tmp-${id}-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    // 1) Captions are small, fast and never need Whisper.
    const subArgs = [
      '--no-warnings', '--skip-download',
      '--write-subs', '--write-auto-subs',
      '--sub-langs', 'en.*,en',
      '--sub-format', 'vtt',
      '-o', path.join(tmpDir, '%(id)s.%(ext)s'),
      url,
    ];
    const subRun = await spawnTool('yt-dlp', subArgs, SUBS_TIMEOUT_MS);
    const subUn = unavailable(subRun, 'yt-dlp');
    if (subUn) return subUn;
    const vtt = findLargest(tmpDir, '.vtt');
    if (vtt) {
      const text = vttToText(fs.readFileSync(vtt, 'utf8'));
      if (text.trim()) {
        const saved = transcriptFile({ info, text, source: 'captions (youtube)', allowedDir, outPathInput });
        return {
          status: 'ok',
          result: `${saved.rel} · captions · ${saved.chars} chars`,
          data: { path: saved.rel, title: info.title, source: 'captions', chars: saved.chars, url: info.webpage_url || url },
        };
      }
    }

    // 2) No captions: local Whisper, capped by duration.
    const duration = Number(info.duration) || 0;
    if (duration > MAX_WHISPER_SECONDS) {
      return {
        status: 'error',
        result: `No captions; ${Math.round(duration / 60)} min exceeds the ${MAX_WHISPER_SECONDS / 60} min local Whisper cap`,
      };
    }

    const audioArgs = [
      '--no-warnings',
      '-f', 'bestaudio/best',
      '-x', '--audio-format', 'mp3',
      '--postprocessor-args', '-ar 16000 -ac 1',
      '-o', path.join(tmpDir, '%(id)s.%(ext)s'),
      url,
    ];
    const audioRun = await spawnTool('yt-dlp', audioArgs, AUDIO_TIMEOUT_MS);
    const audioUn = unavailable(audioRun, 'yt-dlp');
    if (audioUn) return audioUn;
    if (audioRun.error && audioRun.error.code === 'ETIMEDOUT') {
      return { status: 'error', result: `Audio download timed out after ${AUDIO_TIMEOUT_MS / 1000}s` };
    }
    if (audioRun.status !== 0) {
      return { status: 'error', result: `Audio download failed · ${firstLine(audioRun.stderr)}`.slice(0, 300) };
    }
    const audio = findLargest(tmpDir, '.mp3');
    if (!audio) return { status: 'error', result: 'Audio download produced no mp3' };

    const wRun = await spawnTool(
      'whisper',
      [audio, '--model', 'small', '--output_format', 'txt', '--output_dir', tmpDir, '--fp16', 'False', '--verbose', 'False'],
      WHISPER_TIMEOUT_MS,
    );
    const wUn = unavailable(wRun, 'whisper');
    if (wUn) return wUn;
    if (wRun.error && wRun.error.code === 'ETIMEDOUT') {
      return { status: 'error', result: `Whisper timed out after ${WHISPER_TIMEOUT_MS / 1000}s` };
    }
    if (wRun.status !== 0) {
      return { status: 'error', result: `Whisper failed · ${firstLine(wRun.stderr)}`.slice(0, 300) };
    }
    const txt = findLargest(tmpDir, '.txt');
    if (!txt) return { status: 'error', result: 'Whisper produced no txt output' };
    const text = fs.readFileSync(txt, 'utf8');
    if (!text.trim()) return { status: 'error', result: 'Whisper transcript is empty' };

    const saved = transcriptFile({ info, text, source: 'whisper small (local)', allowedDir, outPathInput });
    return {
      status: 'ok',
      result: `${saved.rel} · whisper small · ${saved.chars} chars`,
      data: { path: saved.rel, title: info.title, source: 'whisper small', chars: saved.chars, url: info.webpage_url || url },
    };
  } finally {
    moveToTrash(tmpDir, trashDir, allowedDir);
  }
}

export async function runResearchTool({ db, allowedDir, trashDir, tool, input = {} }) {
  if (!isResearchTool(tool)) throw new ResearchToolError(`Unknown research tool: ${tool}`, 'UNKNOWN_TOOL');

  if (tool === 'yt.job') {
    const jobId = String(input.id || '').trim();
    if (jobId) {
      const row = db.prepare('SELECT * FROM tool_jobs WHERE id = ?').get(jobId);
      if (!row) return { status: 'not_found', result: `Job not found: ${jobId}` };
      const stale = row.status === 'running' && Date.now() - new Date(row.started_at).getTime() > 30 * 60000;
      return {
        status: 'ok',
        result: stale
          ? `Job ${jobId} is still marked running after ${Math.round((Date.now() - new Date(row.started_at).getTime()) / 60000)} min — the server probably restarted; rerun yt.transcript`
          : `Job ${jobId}: ${row.status}${row.result ? ` · ${row.result}` : ''}`,
        data: { job: row, stale },
      };
    }
    const jobs = db.prepare('SELECT * FROM tool_jobs ORDER BY started_at DESC LIMIT 10').all();
    return {
      status: 'ok',
      result: jobs.length ? `${jobs.length} job(s) · latest ${jobs[0].status}` : 'No async jobs yet — approve a yt.transcript first',
      data: { jobs },
    };
  }

  const url = validateYouTubeUrl(input.url);

  if (tool === 'yt.meta') {
    const meta = await fetchMeta(url);
    if (meta.error) return meta.error;
    const info = meta.info;
    const capsAuto = Object.keys(info.automatic_captions || {});
    const capsManual = Object.keys(info.subtitles || {});
    const durationMin = Math.round((Number(info.duration) || 0) / 60);
    const captionNote = capsManual.includes('en')
      ? 'captions: en (manual)'
      : capsAuto.includes('en') ? 'captions: en (auto)' : 'no en captions';
    return {
      status: 'ok',
      result: `${durationMin} min · ${info.channel || 'unknown'} · ${captionNote}`,
      data: {
        id: info.id,
        title: info.title,
        channel: info.channel || info.uploader || null,
        duration: info.duration ?? null,
        uploadDate: info.upload_date || null,
        viewCount: info.view_count ?? null,
        chapters: Array.isArray(info.chapters) ? info.chapters.length : 0,
        captionLangs: { manual: capsManual.slice(0, 12), auto: capsAuto.slice(0, 12) },
        description: String(info.description || '').slice(0, 800),
        url: info.webpage_url || url,
      },
    };
  }

  return runTranscript({ allowedDir, trashDir, url, outPathInput: input.path });
}
