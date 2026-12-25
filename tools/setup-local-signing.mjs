// Creates the self-signed identity that keeps macOS permissions across local
// builds. Run once. It never opens the login keychain, changes trust settings or
// adds to the keychain search list.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { findIdentity, localIdentityName, lockKeychain, security, signingLayout, unlockKeychain } from './signing-identity.mjs';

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
    unlockKeychain(draft.keychain);
    security('import', file('identity.p12'), '-k', draft.keychain, '-P', password, '-T', '/usr/bin/codesign');
    // Without this list macOS asks for the keychain password at every signature.
    security('set-key-partition-list', '-S', 'apple-tool:,apple:,codesign:', '-s', '-k', password, draft.keychain);
    findIdentity(draft.keychain, localIdentityName);
    lockKeychain(draft.keychain);
    for (const name of ['password', 'certificate', 'keychain']) {
      fs.chmodSync(draft[name], 0o600);
      fs.renameSync(draft[name], layout[name]);
    }
  } finally { fs.rmSync(staging, { recursive: true, force: true }); }
}

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--directory')) throw new Error('Usage: node tools/setup-local-signing.mjs [--directory <folder>]');
if (process.platform !== 'darwin') throw new Error('Local signing needs macOS.');
const layout = args.length ? signingLayout(path.resolve(args[1])) : signingLayout();
fs.mkdirSync(layout.directory, { recursive: true, mode: 0o700 });
const created = !fs.existsSync(layout.keychain);
if (created) createIdentity(layout);
let certificate;
unlockKeychain(layout.keychain);
try {
  // Lock on sleep and after five minutes, in case a build is killed before it
  // can lock the keychain itself. Set on every run, so older setups get it too.
  security('set-keychain-settings', '-l', '-u', '-t', '300', layout.keychain);
  certificate = findIdentity(layout.keychain, localIdentityName);
} finally { lockKeychain(layout.keychain); }
console.log(created
  ? `Created in ${layout.directory}:\n  signing.keychain-db  the identity "${localIdentityName}", valid for 10 years\n  keychain-password    its random password, readable only by you\n  cert.pem             the public certificate`
  : `Already set up in ${layout.directory}; nothing was replaced.`);
console.log(`Certificate SHA-1: ${certificate}`);
if (args.length) console.log(`To build with it, set MINUTESHELF_SIGN_IDENTITY="${localIdentityName}" and MINUTESHELF_SIGN_KEYCHAIN="${layout.keychain}".`);
else console.log('npm run build:app now signs with this identity. Keep the folder private: whoever can read it can sign an app that macOS takes for MinuteShelf.');
if (security('list-keychains', '-d', 'user').includes(`"${layout.keychain}"`)) {
  console.log('This keychain is in your keychain search list, where an earlier version of this script put it. Builds do not need it there, and other apps may ask for its password while it is locked. To remove it, run security list-keychains -d user -s followed by the other paths that security list-keychains -d user prints.');
}
