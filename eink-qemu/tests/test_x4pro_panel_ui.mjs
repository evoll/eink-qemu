import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { panelForMachine } from '../desktop/src/devices.ts';

test('X4 Pro preserves all three selectable panel controllers', () => {
  for (const panel of ['uc8279-68', 'uc8179', 'ssd1677']) {
    assert.equal(panelForMachine('x4pro', panel), panel);
  }
});

test('X4 Classic preserves all three selectable panel controllers', () => {
  for (const panel of ['uc8279-68', 'uc8179', 'ssd1677']) {
    assert.equal(panelForMachine('x4classic', panel), panel);
  }
});

test('setup UI does not hide SSD1677 for X4 Pro', async () => {
  const source = await readFile(new URL('../desktop/src/setup.ts', import.meta.url), 'utf8');
  assert.match(source, /panel\.hidden = device !== 'x4pro' && device !== 'x4classic';/);
  assert.match(source, /b\.hidden = false;/);
  assert.doesNotMatch(source, /b\.hidden = b\.dataset\.panel === 'ssd1677'/);
});

test('web resource preparation generates the X4 Pro SSD1677 screenType seed', async () => {
  const script = await readFile(new URL('../desktop/scripts/prepare-resources.sh', import.meta.url), 'utf8');
  assert.match(script, /nvs-x4pro-ssd1677\\.bin/);
  assert.match(script, /\\('ssd1677', 3\\)/);
});
