/**
 * Device registry: the parts Machines (ojee-fleet) leans on.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { DeviceRegistry } from '../src/devices.js';

const write = (list) => {
  const dir = mkdtempSync(join(tmpdir(), 'devices-'));
  const file = join(dir, 'devices.json');
  writeFileSync(file, JSON.stringify(list));
  return file;
};

test('a loopback ssh host on another machine loses its shell instead of opening one on the gateway', () => {
  const warn = console.warn; console.warn = () => {};
  try {
    const reg = new DeviceRegistry({ file: write([
      { id: 'loq-linux', name: 'LOQ', host: '127.0.0.1', transport: 'ssh', ssh: { username: 'u' } },
      { id: 'self', name: 'Gateway', host: '127.0.0.1', transport: 'ssh', local: true, ssh: { username: 'u' } },
    ]) });
    const [loq, self] = reg.list();
    assert.equal(loq.hasShell, false);
    assert.equal(self.hasShell, true);
  } finally { console.warn = warn; }
});

test('boot target and os are published; the command never is', () => {
  const reg = new DeviceRegistry({ file: write([
    { id: 'loq-linux', name: 'LOQ', host: '100.1.2.3', transport: 'ssh', os: 'linux',
      ssh: { username: 'u' }, boot: { to: 'loq-windows', label: 'Reboot to Windows', command: 'secret-cmd' } },
  ]) });
  const [d] = reg.list();
  assert.equal(d.os, 'linux');
  assert.deepEqual(d.boot, { to: 'loq-windows', label: 'Reboot to Windows' });
  assert.ok(!JSON.stringify(d).includes('secret-cmd'));
  assert.equal(reg.get('loq-linux').boot.command, 'secret-cmd');
});

test('an rdp port is knocked on once a minute while the host shell stays up', async () => {
  const reg = new DeviceRegistry({ file: write([
    { id: 'srv', name: 'Server', host: '100.1.2.3', port: 3389, transport: 'rdp',
      ssh: { host: '100.1.2.3', port: 22, username: 'u' } },
  ]) });
  const knocks = { 22: 0, 3389: 0 };
  let up = { 22: true, 3389: true };
  reg.probe = async (device, target = null) => {
    const port = (target || reg.probeTarget(device)).port;
    knocks[port] += 1;
    return { online: up[port], latencyMs: up[port] ? 1 : null, error: up[port] ? null : 'ECONNREFUSED' };
  };
  const dev = reg.get('srv');
  for (let i = 0; i < 5; i++) await reg.refresh(dev);
  assert.deepEqual(knocks, { 22: 5, 3389: 1 });
  assert.equal(reg.list()[0].online, true);

  // The host going away is still seen on the very next tick.
  up = { 22: false, 3389: false };
  await reg.refresh(dev);
  assert.equal(knocks[3389], 2);
  assert.equal(reg.list()[0].online, false);
  assert.equal(reg.list()[0].shellOnline, false);
});
