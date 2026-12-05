// Pure-rule checks for the local speech helper. Needs no model, audio device or network.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const build = path.join(root, '.build');
fs.mkdirSync(build, { recursive: true });
const binary = path.join(build, 'local-speech-core-tests');
const compile = ['swiftc', '-parse-as-library', '-swift-version', '5', '-target', 'arm64-apple-macos15.0',
  '-module-cache-path', path.join(build, 'module-cache')];
const overlay = path.join(build, 'swift-vfs.json');
if (fs.existsSync(overlay)) compile.push('-vfsoverlay', overlay);
compile.push(path.join(root, 'native', 'LocalSpeechCore.swift'), path.join(root, 'test', 'LocalSpeechCoreTests.swift'), '-o', binary);
for (const [command, values] of [['/usr/bin/xcrun', compile], [binary, []]]) {
  const result = spawnSync(command, values, { cwd: root, stdio: 'inherit', timeout: 120000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${path.basename(command)} failed (${result.signal || result.status}).`);
}
