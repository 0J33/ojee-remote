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
