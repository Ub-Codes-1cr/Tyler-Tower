// Tyler Tower v2 — Phase 8D Playwright Browser tools
// browser.read is [R]: open a public page headlessly and return its text.
// browser.screenshot is [W]: page capture written inside the allowed work folder.
// Uses the locally installed Chrome/Edge through playwright-core (no browser
// downloads, no paid services).
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveSafePath } from './folder-guard.mjs';

export class BrowserToolError extends Error {
  constructor(message, code = 'INVALID_INPUT') {
    super(message);
    this.name = 'BrowserToolError';
    this.code = code;
  }
}

export const BROWSER_TOOLS = {
  'browser.read': { level: 'R', description: 'Open a page headlessly and return title + visible text' },
  'browser.screenshot': { level: 'W', description: 'Capture a page to a PNG inside the allowed work folder' },
};

const PAGE_TIMEOUT_MS = 20000;
const MAX_TEXT = 6000;

export function isBrowserTool(tool) {
  return Object.hasOwn(BROWSER_TOOLS, tool);
}

export function browserToolLevel(tool) {
  return BROWSER_TOOLS[tool]?.level || null;
}

export function listBrowserTools() {
  return Object.entries(BROWSER_TOOLS).map(([id, def]) => ({ id, ...def }));
}

export function summarizeBrowserInput(tool, input = {}) {
  const url = String(input?.url || '').trim();
  if (tool === 'browser.screenshot') return `${url || '(no url)'} → ${input?.path || 'browser-shots/'}`;
  return url ? url.slice(0, 200) : '(no url)';
}

export function validatedUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new BrowserToolError('URL is required (url)', 'INVALID_URL');
  if (s.length > 2000) throw new BrowserToolError('URL is too long (max 2000 chars)', 'INVALID_URL');
  let u;
  try { u = new URL(s); } catch { throw new BrowserToolError(`Invalid URL: ${s.slice(0, 120)}`, 'INVALID_URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new BrowserToolError('Only http/https URLs are allowed', 'INVALID_URL');
  }
  return u.toString();
}

// Queue-time checks: a bad URL or an outside output path is refused before Approvals.
export function preflightBrowserTool(tool, input, allowedDir) {
  if (!isBrowserTool(tool)) throw new BrowserToolError(`Unknown browser tool: ${tool}`, 'UNKNOWN_TOOL');
  validatedUrl(input?.url);
  if (tool === 'browser.screenshot') {
    resolveSafePath(allowedDir, input?.path || defaultShotPath());
  }
}

function defaultShotPath() {
  return path.join('browser-shots', `shot-${Date.now()}.png`);
}

async function launchBrowser() {
  const failed = [];
  for (const channel of ['chrome', 'msedge']) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch (err) {
      failed.push(`${channel}: ${String(err.message || err).split('\n')[0]}`);
    }
  }
  throw new BrowserToolError(`No local Chrome/Edge available (${failed.join('; ')})`, 'BROWSER_UNAVAILABLE');
}

export async function runBrowserTool({ allowedDir, tool, input = {} }) {
  if (!isBrowserTool(tool)) throw new BrowserToolError(`Unknown browser tool: ${tool}`, 'UNKNOWN_TOOL');
  const url = validatedUrl(input.url);

  let browser;
  try {
    browser = await launchBrowser();
  } catch (err) {
    if (err.code === 'BROWSER_UNAVAILABLE') return { status: 'unavailable', result: err.message };
    throw err;
  }

  let shot = null;
  if (tool === 'browser.screenshot') {
    const target = resolveSafePath(allowedDir, input.path || defaultShotPath());
    if (!target.toLowerCase().endsWith('.png')) {
      throw new BrowserToolError('Screenshot path must end in .png', 'INVALID_INPUT');
    }
    shot = { abs: target, rel: path.relative(allowedDir, target) };
  }

  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: PAGE_TIMEOUT_MS });

    if (tool === 'browser.read') {
      const title = await page.title();
      const text = await page.evaluate(() => document.body?.innerText || '');
      const clipped = text.slice(0, MAX_TEXT);
      return {
        status: 'ok',
        result: `HTTP ${res?.status() ?? '?'} · ${title.slice(0, 120) || '(no title)'} · ${text.length} chars`,
        data: { url: page.url(), title, httpStatus: res?.status() ?? null, text: clipped, truncated: text.length > MAX_TEXT },
      };
    }

    fs.mkdirSync(path.dirname(shot.abs), { recursive: true });
    await page.screenshot({ path: shot.abs, fullPage: true, timeout: PAGE_TIMEOUT_MS });
    const bytes = fs.statSync(shot.abs).size;
    return {
      status: 'ok',
      result: `${shot.rel} · ${Math.round(bytes / 1024)} KB`,
      data: { path: shot.rel, bytes, url: page.url(), title: await page.title() },
    };
  } catch (err) {
    if (String(err?.name || '').includes('Timeout')) {
      return { status: 'error', result: `Timed out after ${Math.round(PAGE_TIMEOUT_MS / 1000)}s` };
    }
    return { status: 'error', result: String(err?.message || err).split('\n')[0].slice(0, 300) };
  } finally {
    await browser.close().catch(() => {});
  }
}
