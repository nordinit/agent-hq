import { execFileSync } from 'node:child_process';

const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
execFileSync('gh', [
  'workflow', 'run', 'release-images.yml', '--repo', 'nordinit/agent-hq', '--ref', 'main',
  '--field', `revision=${revision}`,
], { stdio: 'inherit' });
