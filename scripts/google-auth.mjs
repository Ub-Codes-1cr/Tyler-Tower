// Tyler Tower — one-time Google OAuth helper.
// Reads TYLER_GOOGLE_CLIENT_ID / TYLER_GOOGLE_CLIENT_SECRET from the environment only,
// opens the Google consent screen on a loopback redirect, and prints the refresh token
// so the owner can set TYLER_GOOGLE_REFRESH_TOKEN. Nothing is written to disk.
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';

const PORT = 53682;
const REDIRECT = `http://127.0.0.1:${PORT}/oauth2callback`;
const SCOPES = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/calendar',
].join(' ');
const CLIENT_ID = process.env.TYLER_GOOGLE_CLIENT_ID || '';
const CLIENT_SECRET = process.env.TYLER_GOOGLE_CLIENT_SECRET || '';

function fail(message) {
  console.error(`\n✗ ${message}\n`);
  process.exit(1);
}

if (!CLIENT_ID || !CLIENT_SECRET) {
  fail([
    'Set TYLER_GOOGLE_CLIENT_ID and TYLER_GOOGLE_CLIENT_SECRET first (environment variables, never code).',
    'Create a Desktop OAuth client at console.cloud.google.com → Credentials.',
    'Example (PowerShell): $env:TYLER_GOOGLE_CLIENT_ID="..."; $env:TYLER_GOOGLE_CLIENT_SECRET="..."; npm run google:auth',
  ].join('\n'));
}

const state = crypto.randomBytes(24).toString('hex');
const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
authUrl.searchParams.set('client_id', CLIENT_ID);
authUrl.searchParams.set('redirect_uri', REDIRECT);
authUrl.searchParams.set('response_type', 'code');
authUrl.searchParams.set('scope', SCOPES);
authUrl.searchParams.set('access_type', 'offline');
authUrl.searchParams.set('prompt', 'consent');
authUrl.searchParams.set('state', state);

function page(res, code, text) {
  res.writeHead(code, { 'content-type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><meta charset="utf-8"><body style="font-family:system-ui;background:#111;color:#eee;padding:40px"><h2>Tyler Tower · Google</h2><p>${text}</p></body>`);
}

async function exchange(code) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    client_id: CLIENT_ID,
    client_secret: CLIENT_SECRET,
    redirect_uri: REDIRECT,
  });
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason = json.error_description || json.error || `HTTP ${res.status}`;
    throw new Error(`token exchange failed: ${reason}`);
  }
  return json;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname !== '/oauth2callback') {
    page(res, 404, 'Not found.');
    return;
  }
  if (url.searchParams.get('state') !== state) {
    page(res, 400, 'State mismatch — close this tab and rerun the helper.');
    fail('Consent callback state did not match; nothing was exchanged.');
  }
  if (url.searchParams.get('error')) {
    page(res, 400, 'Google returned an error; see the terminal.');
    fail(`Google returned: ${url.searchParams.get('error')}`);
  }
  const code = url.searchParams.get('code');
  if (!code) {
    page(res, 400, 'Missing authorization code.');
    fail('Callback had no authorization code.');
  }
  try {
    const tokens = await exchange(code);
    page(res, 200, 'Done — the refresh token is printed in the Tyler Tower terminal. You can close this tab.');
    console.log('\n✓ Google tokens received.');
    if (!tokens.refresh_token) {
      console.error('  No refresh_token returned. Remove Tyler Tower from https://myaccount.google.com/permissions and rerun.');
    } else {
      console.log('\n  Set this environment variable (do not paste it anywhere else):\n');
      console.log(`  TYLER_GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}\n`);
    }
    console.log(`  Access token scope: ${tokens.scope || '(not reported)'}`);
    console.log('  Nothing was written to disk. Restart Tyler Tower after setting the variable.\n');
    setTimeout(() => { server.close(); process.exit(tokens.refresh_token ? 0 : 1); }, 500);
  } catch (err) {
    page(res, 500, 'Token exchange failed — see the terminal.');
    fail(err.message);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('\nTyler Tower · Google consent\n');
  console.log('Open this URL in the browser signed in as your Google account:\n');
  console.log(`  ${authUrl.toString()}\n`);
  console.log(`Waiting for the loopback callback on ${REDIRECT} (5 min timeout)…`);
  try {
    if (!process.argv.includes('--no-open')) {
      spawn('cmd', ['/c', 'start', '', authUrl.toString()], { windowsHide: true, detached: true }).unref();
    }
  } catch {
    // Opening the browser is best-effort; the URL above is always usable.
  }
});

setTimeout(() => fail('No consent received within 5 minutes; nothing was exchanged.'), 300000);
