import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { localIdentityName, resolveSigning, signatureOutput, signingLayout } from '../tools/signing-identity.mjs';

const setup = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'tools', 'setup-local-signing.mjs');
const macOnly = { skip: process.platform !== 'darwin' && 'needs the macOS keychain and codesign' };

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 60000, ...options });
  assert.equal(result.status, 0, `${path.basename(command)} failed: ${result.error || result.stderr}`);
  return result.stdout;
}
function temporary(t) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'minuteshelf-signing-')));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
const searchList = env => run('/usr/bin/security', ['list-keychains', '-d', 'user'], { env });
// Reads the state only. The security tool has no such command: asking it about a
// locked keychain opens a password dialog.
const isUnlocked = keychain => run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', `ObjC.import('Security');
  function run([file]) { const keychain = Ref(), status = Ref();
    if ($.SecKeychainOpen(file, keychain) || $.SecKeychainGetStatus(keychain[0], status)) throw new Error('No keychain status');
    return Boolean(status[0] & 1); }`, keychain]).trim() === 'true';
const requirement = file => /designated => (.+)/.exec(signatureOutput(file, '-r-'))[1];
const cdhash = file => /^CDHash=(.+)$/m.exec(signatureOutput(file, '--verbose=4'))[1];

test('a build signs ad hoc only when no identity is set up', t => {
  const layout = signingLayout(path.join(temporary(t), 'absent'));
  assert.equal(resolveSigning({}, layout).kind, 'adhoc');
  assert.equal(resolveSigning({ MEETING_SIGN_IDENTITY: 'Developer ID Application: Example' }, layout).kind, 'developer-id');
  assert.throws(() => resolveSigning({ MEETING_SIGN_IDENTITY: 'Example' }, layout), /Developer ID Application/);
  assert.throws(() => resolveSigning({ MINUTESHELF_SIGN_IDENTITY: 'Example' }, layout), /together/);
  assert.throws(() => resolveSigning({ MINUTESHELF_SIGN_KEYCHAIN: '/example' }, layout), /together/);
  // An unusable identity must stop the build instead of dropping the grants.
  fs.mkdirSync(layout.directory); fs.writeFileSync(layout.keychain, 'not a keychain');
  assert.throws(() => resolveSigning({}, layout), /password file/);
  assert.equal(resolveSigning({ MINUTESHELF_SIGN_IDENTITY: '-' }, layout).kind, 'adhoc');
});

test('setup creates one lasting identity that gives different builds the same requirement', macOnly, t => {
  const root = temporary(t), directory = path.join(root, 'With Space'), before = searchList();
  const layout = signingLayout(directory);
  const first = run(process.execPath, [setup, '--directory', directory]);
  assert.match(first, /Created in/);
  assert.deepEqual(fs.readdirSync(directory).filter(name => !name.startsWith('.fl')).sort(), ['cert.pem', 'keychain-password', 'signing.keychain-db']);
  for (const name of ['password', 'keychain']) assert.equal(fs.statSync(layout[name]).mode & 0o077, 0, `${name} must be private`);
  const password = fs.readFileSync(layout.password, 'utf8'), certificate = fs.readFileSync(layout.certificate, 'utf8');
  assert(!first.includes(password), 'The password must not be printed');

  assert.equal(isUnlocked(layout.keychain), false, 'Setup must lock the keychain');
  const signing = resolveSigning({}, layout);
  assert.deepEqual([signing.kind, signing.identity, signing.hardened], ['local-identity', localIdentityName, true]);
  assert.equal(isUnlocked(layout.keychain), false, 'Finding the identity must lock the keychain again');
  const second = run(process.execPath, [setup, '--directory', directory]);
  assert.match(second, /Already set up/);
  assert.equal(fs.readFileSync(layout.password, 'utf8'), password);
  assert.equal(fs.readFileSync(layout.certificate, 'utf8'), certificate);
  assert.equal(resolveSigning({}, layout).certificateSHA1, signing.certificateSHA1);

  signing.unlock();
  assert.equal(isUnlocked(layout.keychain), true);
  const settings = spawnSync('/usr/bin/security', ['show-keychain-info', layout.keychain], { encoding: 'utf8', timeout: 60000 });
  assert.match(settings.stderr, /lock-on-sleep timeout=300s/);
  const builds = ['/bin/echo', '/bin/cat'].map((source, index) => {
    const binary = path.join(root, `build-${index}`, 'helper');
    fs.mkdirSync(path.dirname(binary)); fs.copyFileSync(source, binary);
    run('/usr/bin/codesign', ['--force', ...signing.arguments, binary]);
    run('/usr/bin/codesign', ['--verify', '--strict', binary]);
    return binary;
  });
  signing.lock();
  assert.equal(isUnlocked(layout.keychain), false);
  assert.notEqual(cdhash(builds[0]), cdhash(builds[1]));
  assert.equal(requirement(builds[0]), requirement(builds[1]));
  assert.equal(requirement(builds[0]), `identifier helper and certificate leaf = H"${signing.certificateSHA1}"`);
  assert.equal(searchList(), before, 'An explicit directory must leave the keychain search list alone');
});

test('setup leaves the keychain search list alone and says when an older version changed it', macOnly, t => {
  const home = temporary(t), env = { ...process.env, HOME: home, CFFIXED_USER_HOME: home }, real = searchList();
  fs.mkdirSync(path.join(home, 'Library', 'Preferences'), { recursive: true });
  const isolated = searchList(env), first = run(process.execPath, [setup], { env });
  assert.match(first, /Created in/);
  assert.doesNotMatch(first, /search list/);
  assert.equal(searchList(env), isolated);
  assert.equal(searchList(), real);
  if (isolated === real) return t.diagnostic('this macOS keeps one search list for every HOME: the older entry was not tested');
  const keychain = path.join(home, 'Library', 'Application Support', 'MinuteShelf Signing', 'signing.keychain-db');
  run('/usr/bin/security', ['list-keychains', '-d', 'user', '-s', keychain], { env });
  assert.match(run(process.execPath, [setup], { env }), /To remove it/);
  assert.equal(searchList(), real, 'The real search list must not change');
});
