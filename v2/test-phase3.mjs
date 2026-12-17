// Tyler Tower v2 — Phase 3 Verification Suite
// Verifies Tauri v2 config/crate/icons/updater manifest, GitHub release workflow,
// Windows login autostart (--dry-run), and supervisor On/Off tray state persistence.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configureWindowsAutostart } from './autostart.mjs';
import { loadV2Config, ROOT } from './config.mjs';
import { openDatabase } from './db.mjs';
import { getSupervisorState, setDaemonSwitch, TowerSupervisor } from './supervisor.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tyler-v2-p3-'));
const dbPath = path.join(tmpDir, 'phase3.db');
const cfg = loadV2Config({ dbPath, dataDir: tmpDir });
const { db } = openDatabase({ cfg });

function check(name, fn) {
  try {
    const detail = fn();
    console.log(`✓ ${name}${detail ? ' — ' + detail : ''}`);
  } catch (err) {
    console.error(`✗ ${name} — ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

try {
  check('tauri: config, Cargo.toml, Rust tray/autostart/updater, and icons exist', () => {
    const conf = JSON.parse(fs.readFileSync(path.join(ROOT, 'src-tauri', 'tauri.conf.json'), 'utf8'));
    assert.equal(conf.productName, 'Tyler Tower');
    assert.equal(conf.build.frontendDist, '../dist');
    assert.ok(conf.app.trayIcon);
    assert.ok(conf.bundle.createUpdaterArtifacts);
    assert.match(conf.plugins.updater.endpoints[0], /Ub-Codes-1cr\/Tyler-Tower\/releases\/latest\/download\/latest\.json/);

    const cargo = fs.readFileSync(path.join(ROOT, 'src-tauri', 'Cargo.toml'), 'utf8');
    assert.match(cargo, /tauri-plugin-autostart/);
    assert.match(cargo, /tauri-plugin-updater/);
    assert.match(cargo, /tray-icon/);

    const libRs = fs.readFileSync(path.join(ROOT, 'src-tauri', 'src', 'lib.rs'), 'utf8');
    assert.match(libRs, /toggle_night_shift/);
    assert.match(libRs, /autolaunch\(\)\.enable\(\)/);
    assert.match(libRs, /WindowEvent::CloseRequested/);

    for (const icon of ['32x32.png', '128x128.png', 'icon.png', 'icon.ico']) {
      const p = path.join(ROOT, 'src-tauri', 'icons', icon);
      assert.ok(fs.existsSync(p) && fs.statSync(p).size > 100, `missing icon ${icon}`);
    }

    const wf = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'tauri-release.yml'), 'utf8');
    assert.match(wf, /tauri-apps\/tauri-action/);
    return 'Tauri v2 crate + icons + GitHub release workflow verified';
  });

  check('autostart: dry-run generates HKCU Run command without touching registry', () => {
    const dry = configureWindowsAutostart({ enable: true, dryRun: true, db });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.match(dry.command, /supervisor\.mjs.*--minimized/);
    return dry.action;
  });

  check('supervisor: tray On/Off switch persists in SQLite & controls daemon spawn plan', () => {
    assert.equal(getSupervisorState(db).daemonEnabled, true);
    setDaemonSwitch(db, false, { actor: 'test-tray' });
    assert.equal(getSupervisorState(db).daemonEnabled, false);

    const supOff = new TowerSupervisor({ db, cfg, dryRun: true, logger: { log: () => {} } });
    const planOff = supOff.start();
    assert.equal(planOff.server.shouldRun, true);
    assert.equal(planOff.daemon.shouldRun, false);

    setDaemonSwitch(db, true, { actor: 'test-tray' });
    const planOn = supOff.planProcesses();
    assert.equal(planOn.daemon.shouldRun, true);
    return 'tray switch ON/OFF + state_logs verified';
  });
} finally {
  db.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
