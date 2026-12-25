// Chooses how a build is signed, and checks what the signature promises.
// macOS ties Screen Recording and Microphone grants to the designated
// requirement. An ad-hoc one names a single build; one that names a certificate
// stays the same across builds, so the grants do too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { binaryFiles, validateAppSignature, validateBinarySignature } from './bundle-policy.mjs';

export const localIdentityName = 'MinuteShelf Local Signing';
const keychainName = 'signing.keychain-db', passwordName = 'keychain-password';

export function signingLayout(directory = path.join(os.homedir(), 'Library', 'Application Support', 'MinuteShelf Signing')) {
  return { directory, keychain: path.join(directory, keychainName), password: path.join(directory, passwordName), certificate: path.join(directory, 'cert.pem') };
}

// Arguments go through stdin: a password on the command line is visible to
// every process of every user while the command runs.
export function security(...words) {
  const line = words.map(word => {
    if (/["\\\r\n]/.test(word)) throw new Error('Signing paths, names and passwords cannot contain quotes, backslashes or line breaks.');
    return `"${word}"`;
  }).join(' ');
  const result = spawnSync('/usr/bin/security', ['-i'], { encoding: 'utf8', input: `${line}\n`, maxBuffer: 16 * 1024 * 1024 });
  if (result.error) throw result.error;
  // Name the operation only: its arguments can hold the password.
  if (result.status !== 0) throw new Error(`security ${words[0]} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

// One process uses the signing keychain at a time: a build that locked it
// while another build's codesign was running made that signature fail.
// The holder's pid is in <keychain>.in-use; a dead holder's file is taken over.
const held = new Set();
function holderAlive(file) {
  try { const pid = Number(fs.readFileSync(file, 'utf8')); if (!Number.isInteger(pid) || pid < 1) return false; process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}
function acquire(keychain) {
  if (held.has(keychain)) return;
  const file = `${keychain}.in-use`, deadline = Date.now() + 15 * 60_000;
  for (;;) {
    try { fs.writeFileSync(file, String(process.pid), { flag: 'wx', mode: 0o600 }); break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (!holderAlive(file)) { try { fs.unlinkSync(file); } catch {} continue; }
      if (Date.now() > deadline) throw new Error(`Another build has used the signing keychain for 15 minutes: ${file}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
  if (!held.size) process.once('exit', () => { for (const one of held) { try { fs.unlinkSync(`${one}.in-use`); } catch {} } });
  held.add(keychain);
}
function release(keychain) { if (held.delete(keychain)) { try { fs.unlinkSync(`${keychain}.in-use`); } catch {} } }

export function unlockKeychain(keychain, passwordFile = path.join(path.dirname(keychain), passwordName)) {
  if (!fs.existsSync(keychain)) throw new Error(`The signing keychain is missing: ${keychain}`);
  if (!fs.existsSync(passwordFile)) throw new Error(`The signing keychain has no password file: ${passwordFile}`);
  acquire(keychain);
  try { security('unlock-keychain', '-p', fs.readFileSync(passwordFile, 'utf8').trim(), keychain); }
  catch (error) { release(keychain); throw error; }
}

export function lockKeychain(keychain) { try { security('lock-keychain', keychain); } finally { release(keychain); } }

// A self-signed certificate is never "valid" to find-identity -v, so list all.
export function findIdentity(keychain, name) {
  const matches = new Map([...security('find-identity', '-p', 'codesigning', keychain).matchAll(/^\s*\d+\) ([0-9A-F]{40}) "(.+)"/gm)]
    .map(([, hash, label]) => [hash.toLowerCase(), label]));
  const found = [...matches].filter(([hash, label]) => label === name || hash === name.toLowerCase());
  if (found.length !== 1) throw new Error(`Expected one code-signing identity named "${name}" in ${keychain}, found ${found.length}.`);
  return found[0][0];
}

// An identity that exists but cannot be used is an error. Falling back to
// ad-hoc signing there would silently drop the grants it was made to keep.
// The keychain is left locked: call unlock() to sign and lock() afterwards.
export function resolveSigning(env = process.env, layout = signingLayout()) {
  const developer = env.MEETING_SIGN_IDENTITY?.trim(), named = env.MINUTESHELF_SIGN_IDENTITY?.trim(), namedKeychain = env.MINUTESHELF_SIGN_KEYCHAIN?.trim();
  if (developer && developer !== '-') {
    if (named || namedKeychain) throw new Error('Set MEETING_SIGN_IDENTITY or MINUTESHELF_SIGN_IDENTITY, not both.');
    if (!developer.startsWith('Developer ID Application:')) throw new Error('MEETING_SIGN_IDENTITY must name a Developer ID Application certificate.');
    return { kind: 'developer-id', identity: developer, hardened: true, arguments: ['--sign', developer, '--timestamp'], unlock() {}, lock() {} };
  }
  const adhoc = { kind: 'adhoc', identity: '-', hardened: false, arguments: ['--sign', '-'], unlock() {}, lock() {} };
  if (developer === '-' || (named === '-' && !namedKeychain)) return adhoc;
  if (Boolean(named) !== Boolean(namedKeychain)) throw new Error('Set MINUTESHELF_SIGN_IDENTITY and MINUTESHELF_SIGN_KEYCHAIN together.');
  if (!named && !fs.existsSync(layout.keychain)) return adhoc;
  const keychain = namedKeychain ? path.resolve(namedKeychain) : layout.keychain, identity = named || localIdentityName;
  const unlock = () => unlockKeychain(keychain), lock = () => lockKeychain(keychain);
  let certificateSHA1;
  unlock();
  try { certificateSHA1 = findIdentity(keychain, identity); } finally { lock(); }
  // --keychain is enough for codesign to find the identity, and checking a
  // signature reads the certificate inside it: no search list entry is needed.
  return { kind: 'local-identity', identity, hardened: true, certificateSHA1, unlock, lock,
    arguments: ['--sign', certificateSHA1, '--keychain', keychain, '--timestamp=none'] };
}

export function signatureOutput(target, ...arguments_) {
  const result = spawnSync('/usr/bin/codesign', ['--display', ...arguments_, target], { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Could not inspect the signature of ${path.basename(target)}`);
  return `${result.stdout}\n${result.stderr}`;
}

export function checkBundleSignature(app, information) {
  const verify = (...values) => {
    const result = spawnSync('/usr/bin/codesign', ['--verify', '--strict', ...values], { encoding: 'utf8' });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`The code signature is not valid: ${result.stderr.trim()}`);
  };
  for (const relative of binaryFiles) {
    const binary = path.join(app, relative);
    verify(binary);
    validateBinarySignature(relative, { display: signatureOutput(binary, '--verbose=4'), requirements: signatureOutput(binary, '-r-'),
      entitlements: signatureOutput(binary, '--entitlements', '-', '--xml') }, information);
  }
  verify('--deep', app);
  return validateAppSignature(signatureOutput(app, '--verbose=4'), signatureOutput(app, '-r-'), information);
}
