import assert from 'node:assert/strict';
import test from 'node:test';
import { tenantOperatorAgentPayload } from './tenantAgentEdit.ts';

const opened = {
  name: 'Casper', model: 'claude-sonnet-5-5', hooks_url: null, timeout_seconds: 86400, status: 'idle',
  session_key: 'agent:casper:main', workspace_path: '/srv/casper', runtime_type: 'claude-code',
  runtime_config: { workingDirectory: '/srv/casper', allowedTools: ['Read'], effort: 'medium', maxTurns: undefined },
};

test('named operator payload sends only changed tenant fields', () => {
  const payload = tenantOperatorAgentPayload({
    ...opened, model: 'claude-opus-5-5', hooks_url: 'https://gateway.example.org', workspace_path: '/elsewhere',
  }, opened, null);
  assert.deepEqual(payload, { model: 'claude-opus-5-5', hooks_url: 'https://gateway.example.org' });
});

test('form defaults that were not touched never reach the API', () => {
  // The stored config has no effort; the form shows its default (medium). Saving another
  // change must not write that default.
  const payload = tenantOperatorAgentPayload({ ...opened, name: 'Casper K' }, opened, { workingDirectory: '/srv/casper' });
  assert.deepEqual(payload, { name: 'Casper K' });
});

test('changed runtime keys are laid over the stored config, host keys untouched', () => {
  const stored = JSON.stringify({ workingDirectory: '/srv/casper', allowedTools: ['Read'], effort: 'medium', maxTurns: 30, claudeConfigDir: '/home/casper' });
  const payload = tenantOperatorAgentPayload({
    ...opened,
    runtime_config: { workingDirectory: '/changed', allowedTools: ['Read', 'Bash'], effort: 'high', maxTurns: 40 },
  }, opened, stored);
  assert.deepEqual(payload, {
    runtime_config: { workingDirectory: '/srv/casper', allowedTools: ['Read'], effort: 'high', maxTurns: 40, claudeConfigDir: '/home/casper' },
  });
});

test('an emptied runtime field removes its key', () => {
  const withTurns = { ...opened, runtime_config: { ...opened.runtime_config, maxTurns: 30 } };
  const payload = tenantOperatorAgentPayload({ ...withTurns, runtime_config: { ...withTurns.runtime_config, maxTurns: undefined } },
    withTurns, { effort: 'medium', maxTurns: 30 });
  assert.deepEqual(payload, { runtime_config: { effort: 'medium' } });
});
