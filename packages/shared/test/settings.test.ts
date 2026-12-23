import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultUserSettings, updateMeRequestSchema, userSettingsSchema } from '../src/index.ts';

test('a settings patch carries only what was sent', () => {
  assert.deepEqual(updateMeRequestSchema.parse({ settings: { showTapHint: false } }).settings, { showTapHint: false });
  assert.deepEqual(updateMeRequestSchema.parse({ settings: { timezone: 'Europe/Madrid' } }).settings, { timezone: 'Europe/Madrid' });
  assert.deepEqual(updateMeRequestSchema.parse({ settings: {} }).settings, {});
});

test('a settings patch still rejects bad values', () => {
  assert.equal(updateMeRequestSchema.safeParse({ settings: { timezone: 'Madrid' } }).success, false);
  assert.equal(updateMeRequestSchema.safeParse({ settings: { warnSeconds: 999 } }).success, false);
});

test('the defaults are a complete, valid set', () => {
  assert.equal(userSettingsSchema.safeParse(defaultUserSettings).success, true);
});
