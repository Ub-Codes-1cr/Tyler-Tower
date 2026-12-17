// Tyler Tower v2 — Remote Worker Node Client (for Ubuntu PC over Tailscale)
// Connects to the single Legion SQLite server over Tailscale:
//   POST /api/v2/worker/claim    -> claims top queued task
//   POST /api/v2/worker/complete -> posts result/failure back to Legion
// Never creates a local SQLite replica; Legion remains single source of truth.
// Ships with --dry-run mode.
import os from 'node:os';
import { pathToFileURL } from 'node:url';

export class WorkerNodeClient {
  constructor({
    masterUrl,
    token = '',
    workerId = `worker-${os.hostname()}`,
    dryRun = false,
    executor = null,
  }) {
    if (!masterUrl) throw new Error('masterUrl is required (e.g. http://100.x.y.z:4520)');
    this.masterUrl = masterUrl.replace(/\/$/, '');
    this.token = token;
    this.workerId = workerId;
    this.dryRun = dryRun;
    this.executor = executor;
  }

  headers() {
    const h = { 'content-type': 'application/json' };
    if (this.token) h['x-tyler-worker-token'] = this.token;
    return h;
  }

  async claimTask() {
    const res = await fetch(`${this.masterUrl}/api/v2/worker/claim`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ workerId: this.workerId, dryRun: this.dryRun }),
    });
    if (!res.ok) throw new Error(`claim failed: HTTP ${res.status}`);
    return res.json();
  }

  async submitResult(taskId, payload) {
    const res = await fetch(`${this.masterUrl}/api/v2/worker/complete`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify({ workerId: this.workerId, taskId, ...payload }),
    });
    if (!res.ok) throw new Error(`complete failed: HTTP ${res.status}`);
    return res.json();
  }

  async runOnce() {
    const claim = await this.claimTask();
    if (!claim.task) {
      return { action: 'idle', workerId: this.workerId };
    }
    if (this.dryRun) {
      return { action: 'dry_run_would_execute', workerId: this.workerId, task: claim.task };
    }
    if (!this.executor) {
      throw new Error('No task executor configured for live worker run');
    }
    const result = await this.executor(claim.task);
    const ack = await this.submitResult(claim.task.id, result);
    return { action: 'completed', workerId: this.workerId, taskId: claim.task.id, ack };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes('--dry-run');
  const idx = argv.indexOf('--master');
  const masterUrl = idx >= 0 ? argv[idx + 1] : process.env.TYLER_MASTER_URL;
  const tokIdx = argv.indexOf('--token');
  const token = tokIdx >= 0 ? argv[tokIdx + 1] : (process.env.TYLER_WORKER_TOKEN || '');

  if (!masterUrl) {
    console.error('Usage: node v2/worker-node.mjs --master http://<legion-tailscale-ip>:4520 [--token <tok>] [--dry-run]');
    process.exit(1);
  }
  const client = new WorkerNodeClient({ masterUrl, token, dryRun });
  console.log(JSON.stringify(await client.runOnce(), null, 2));
}
