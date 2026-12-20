import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadEnvFile, resolveEnvFilePath } from '../../src/config/load-env.js';

const ROOT = path.resolve('/srv/backend');

test('development and staging (no NODE_ENV, or not production) use .env', () => {
  assert.equal(resolveEnvFilePath({}, ROOT), path.join(ROOT, '.env'));
  assert.equal(resolveEnvFilePath({ NODE_ENV: 'development' }, ROOT), path.join(ROOT, '.env'));
  assert.equal(resolveEnvFilePath({ NODE_ENV: 'staging' }, ROOT), path.join(ROOT, '.env'));
});

test('NODE_ENV=production (Plesk application mode) uses .env.production', () => {
  assert.equal(resolveEnvFilePath({ NODE_ENV: 'production' }, ROOT), path.join(ROOT, '.env.production'));
});

test('DOTENV_CONFIG_PATH overrides the choice and resolves against the backend root', () => {
  assert.equal(
    resolveEnvFilePath({ DOTENV_CONFIG_PATH: '.env.production' }, ROOT),
    path.join(ROOT, '.env.production'),
  );
  assert.equal(
    resolveEnvFilePath({ NODE_ENV: 'production', DOTENV_CONFIG_PATH: '  ' }, ROOT),
    path.join(ROOT, '.env.production'),
  );
  const absolute = path.resolve('/etc/gogetfit/api.env');
  assert.equal(resolveEnvFilePath({ DOTENV_CONFIG_PATH: absolute }, ROOT), absolute);
});

const withTempRoot = (files, fn) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'load-env-'));
  try {
    for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(root, name), body);
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

test('production loads .env.production and never reads .env', () => {
  withTempRoot({ '.env': 'WHICH=dev\n', '.env.production': 'WHICH=prod\n' }, (root) => {
    const target = { NODE_ENV: 'production' };
    const result = loadEnvFile(target, root);
    assert.equal(result.loaded, true);
    assert.equal(target.WHICH, 'prod');
  });
});

test('production with no .env.production loads nothing rather than falling back to .env', () => {
  withTempRoot({ '.env': 'WHICH=dev\n' }, (root) => {
    const target = { NODE_ENV: 'production' };
    const result = loadEnvFile(target, root);
    assert.equal(result.loaded, false);
    assert.equal(target.WHICH, undefined);
  });
});

test('development loads .env, and variables already set by the host win', () => {
  withTempRoot({ '.env': 'WHICH=dev\nPORT=3000\n' }, (root) => {
    const target = { PORT: '8080' };
    loadEnvFile(target, root);
    assert.equal(target.WHICH, 'dev');
    assert.equal(target.PORT, '8080');
  });
});
