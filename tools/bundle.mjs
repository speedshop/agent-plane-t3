import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, linkSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../', import.meta.url));
const [output, ...extra] = process.argv.slice(2);
if (!output || extra.length) throw new Error('Usage: node tools/bundle.mjs OUTPUT_DIRECTORY');
const platform = process.platform + '-' + process.arch;
if (!['darwin-arm64', 'linux-arm64', 'linux-x64'].includes(platform)) {
  throw new Error('Unsupported bundle platform: ' + platform);
}
const destination = resolve(output, 'agent-plane-t3-' + platform + '.tar.gz');
const stage = mkdtempSync(join(dirname(destination), '.ap-t3-'));
try {
  const root = join(stage, 'agent-plane-t3');
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(join(root, 'lib'));
  for (const path of [
    'bin/ap-t3.mjs',
    'lib/dispatcher.mjs',
    'lib/errors.mjs',
    'lib/html_sanitize.mjs',
    'lib/pi.mjs',
    'lib/preview.mjs',
    'lib/sync.mjs',
    'lib/t3_mcp_proxy.mjs',
    'lib/wire.mjs',
    'package.json',
    'README.md',
  ]) {
    copyFileSync(join(source, path), join(root, path));
  }
  copyFileSync(process.execPath, join(root, 'bin/node'));
  copyFileSync(join(dirname(process.execPath), '../LICENSE'), join(root, 'NODE-LICENSE'));
  const archive = join(stage, 'bundle.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', stage, 'agent-plane-t3'], {
    env: { PATH: '/usr/bin:/bin', COPYFILE_DISABLE: '1' },
  });
  linkSync(archive, destination);
  console.log(destination);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
