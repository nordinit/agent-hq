import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const script = path.resolve(__dirname, '../../../../scripts/backup-pg.sh');
let root: string;
const file = (stamp: string) => path.join(root, 'agent-hq-pg_' + stamp + '.dump');
function run(stamp: string, policy = '2|2|2', verify = true, fail = false) {
  return execFileSync('bash', [script, ...(verify ? ['--verify'] : [])], {
    encoding: 'utf8',
    env: {
      PATH: root + ':' + process.env.PATH,
      HOME: root,
      STAMP: stamp,
      POLICY: policy,
      FAIL: fail ? '1' : '0',
      AGENT_HQ_REPO_DIR: root,
      AGENT_HQ_PG_BACKUP_DIR: root,
      AGENT_HQ_PG_BIN: root,
      AGENT_HQ_PG_DATABASE: 'fixture',
    },
  });
}
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), 'test-rotation-'));
  const command = (name: string, body: string) =>
    writeFileSync(path.join(root, name), '#!/bin/bash\n' + body + '\n', { mode: 0o700 });
  command('date', 'echo "$STAMP"');
  command('psql', `if [[ " $* " == *" -qAt "* ]]; then echo "$POLICY"; else echo 1; fi`);
  command('pg_dump', 'for p; do case "$p" in --file=*) echo "$STAMP" > "${p#--file=}";; esac; done');
  command('pg_restore', `if [[ "$1" = "--list" ]]; then echo 1; else exit "$FAIL"; fi`);
  command('createdb', 'exit 0');
  command('dropdb', 'exit 0');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('rotates the union of sparse day, Monday-based week and month buckets without duplicate dumps', () => {
  for (const stamp of [
    '2020-09-01_02-00',
    '2020-11-01_02-00',
    '2020-12-03_02-00',
    '2020-12-31_02-00',
    '2021-01-01_02-00',
    '2021-01-03_02-00',
    '2021-01-04_02-00',
    '2021-01-05_01-00',
    '2021-01-05_02-00',
  ])
    run(stamp);
  const dumps = readdirSync(root)
    .filter((f) => f.endsWith('.dump'))
    .sort();
  expect(dumps).toEqual(
    ['2020-12-31_02-00', '2021-01-03_02-00', '2021-01-04_02-00', '2021-01-05_02-00'].map((stamp) =>
      path.basename(file(stamp)),
    ),
  );
  for (const name of dumps) expect(readFileSync(path.join(root, name + '.verified'), 'utf8')).toBeTruthy();
}, 20000);

it('protects unverified, modified, failed, linked and manual backups and skips rotation on invalid settings', () => {
  const original = '2020-01-02_02-00';
  run(original);
  run('2020-02-02_02-00', '1|1|1', false);
  expect(() => run('2020-03-02_02-00', '1|1|1', true, true)).toThrow();
  expect(run('2020-04-02_02-00', '1|0|1')).toContain('Older backups left intact');
  expect(readFileSync(file(original), 'utf8').trim()).toBe(original);
  writeFileSync(file(original), 'changed');
  writeFileSync(file('predeploy'), 'manual');
  symlinkSync(file('predeploy'), file('2020-01-01_02-00'));
  run('2020-05-02_02-00', '1|1|1');
  for (const [stamp, content] of [
    [original, 'changed'],
    ['2020-02-02_02-00', '2020-02-02_02-00'],
    ['2020-03-02_02-00', '2020-03-02_02-00'],
    ['predeploy', 'manual'],
    ['2020-01-01_02-00', 'manual'],
  ])
    expect(readFileSync(file(stamp), 'utf8').trim()).toEqual(content);
  expect(() => run('2020-05-02_02-00')).toThrow();
}, 20000);
