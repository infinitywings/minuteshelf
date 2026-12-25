// Creates the self-signed identity that keeps macOS permissions across local
// builds. Run once. It never opens the login keychain or changes trust settings.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { findIdentity, localIdentityName, security, signingLayout, unlockKeychain } from './signing-identity.mjs';

function openssl(args) {
  const result = spawnSync('/usr/bin/openssl', args, { encoding: 'utf8' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`openssl ${args[0]} failed: ${result.stderr.trim()}`);
}

function createIdentity(layout) {
  // Everything is finished in a private folder before it gets its final name, so
  // an interrupted run leaves no half-made keychain for the next one to trust.
  const staging = fs.mkdtempSync(path.join(layout.directory, '.setup-')), draft = signingLayout(staging);
  const file = name => path.join(staging, name);
  try {
    const password = crypto.randomBytes(32).toString('hex');
    fs.writeFileSync(draft.password, password, { mode: 0o600 });
    fs.writeFileSync(file('request.cnf'), `[req]\ndistinguished_name=name\nx509_extensions=extensions\nprompt=no\n[name]\nCN=${localIdentityName}\n[extensions]\nbasicConstraints=critical,CA:false\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=critical,codeSigning\n`);
    openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650', '-config', file('request.cnf'), '-keyout', file('key.pem'), '-out', draft.certificate]);
    openssl(['pkcs12', '-export', '-inkey', file('key.pem'), '-in', draft.certificate, '-name', localIdentityName, '-passout', `file:${draft.password}`, '-out', file('identity.p12')]);
    security('create-keychain', '-p', password, draft.keychain);
    security('set-keychain-settings', draft.keychain);
    unlockKeychain(draft.keychain);
    security('import', file('identity.p12'), '-k', draft.keychain, '-P', password, '-T', '/usr/bin/codesign');
    // Without this list macOS asks for the keychain password at every signature.
    security('set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, draft.keychain);
    findIdentity(draft.keychain, localIdentityName);
    for (const name of ['password', 'certificate', 'keychain']) {
      fs.chmodSync(draft[name], 0o600);
      fs.renameSync(draft[name], layout[name]);
    }
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

function searchList() {
  return [...security('list-keychains', '-d', 'user').matchAll(/^\s*"(.+)"\s*$/gm)].map(match => match[1]);
}
function addToSearchList(keychain) {
  const before = searchList();
  if (before.includes(keychain)) return false;
  security('list-keychains', '-d', 'user', '-s', ...before, keychain);
  const after = searchList();
  if ([...before, keychain].some(entry => !after.includes(entry))) throw new Error(`The keychain search list was not updated correctly. It was: ${before.join(', ')}`);
  return true;
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--directory')) throw new Error('Usage: node tools/setup-local-signing.mjs [--directory <folder>]');
if (process.platform !== 'darwin') throw new Error('Local signing needs macOS.');
const layout = args.length ? signingLayout(path.resolve(args[1])) : signingLayout();
fs.mkdirSync(layout.directory, { recursive: true, mode: 0o700 });
const created = !fs.existsSync(layout.keychain);
if (created) createIdentity(layout);
unlockKeychain(layout.keychain);
const certificate = findIdentity(layout.keychain, localIdentityName);
console.log(created
  ? `Created in ${layout.directory}:\n  signing.keychain-db  the identity "${localIdentityName}", valid for 10 years\n  keychain-password    its random password, readable only by you\n  cert.pem             the public certificate`
  : `Already set up in ${layout.directory}; nothing was replaced.`);
console.log(`Certificate SHA-1: ${certificate}`);
if (args.length) console.log(`Not added to your keychain search list. To build with it, set MINUTESHELF_SIGN_IDENTITY="${localIdentityName}" and MINUTESHELF_SIGN_KEYCHAIN="${layout.keychain}".`);
else {
  console.log(addToSearchList(layout.keychain) ? 'Added the keychain to your keychain search list.' : 'The keychain is already in your keychain search list.');
  console.log('npm run build:app now signs with this identity. Keep the folder private: whoever can read it can sign an app that macOS takes for MinuteShelf.');
}
