// An explicit shipping boundary, shared by build, package and relocated-app
// validation. Never package a whole source/build/data directory recursively.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

export const appIdentity = Object.freeze({
  name: 'MinuteShelf', bundleName: 'MinuteShelf.app',
  identifier: 'local.meetingarchive.app', executable: 'MeetingArchive',
  // These identifiers deliberately survive the public rename. Changing them
  // would orphan existing recordings, preferences and credential scopes.
  dataDirectoryName: 'Meeting Archive'
});

export const runtimeModules = Object.freeze([
  'server/agent-access.js', 'server/agent-control.js', 'server/agent-inbox.js',
  'server/analysis-manager.js', 'server/analysis-media.js',
  'server/analysis-providers.js', 'server/analysis-settings.js',
  'server/archive-config.js', 'server/archive-session.js',
  'server/archive-store.js', 'server/archive-timeline.js',
  'server/claude-analysis.js', 'server/codex-analysis.js', 'server/context-pack.js',
  'server/index.js',
  'server/local-speech.js', 'server/local-speech-install.js',
  'server/media-export.js', 'server/meeting-artifacts.js',
  'server/meeting-lifecycle.js', 'server/project-store.js', 'server/upcoming.js',
  'tools/desktop-server.js'
]);
// The MCP server agents start with the bundled Node. Node built-ins only. The page also loads recording-health.js.
export const mcpFiles = Object.freeze(['mcp/minuteshelf-mcp.js', 'mcp/recording-health.js']);
// What connects Claude Code and Codex to the MCP server: a local Claude Code
// marketplace with the plugin, and the Codex instructions and skills.
export const integrationFiles = Object.freeze([
  'integrations/claude-code/.claude-plugin/marketplace.json',
  'integrations/claude-code/plugins/minuteshelf/.claude-plugin/plugin.json',
  'integrations/claude-code/plugins/minuteshelf/.mcp.json',
  'integrations/claude-code/plugins/minuteshelf/skills/meeting-prep/SKILL.md',
  'integrations/claude-code/plugins/minuteshelf/skills/meeting-recall/SKILL.md',
  'integrations/claude-code/plugins/minuteshelf/skills/meeting-record/SKILL.md',
  'integrations/claude-code/plugins/minuteshelf/skills/meeting-summary/SKILL.md',
  'integrations/codex/README.md',
  'integrations/codex/skills/meeting-prep/SKILL.md',
  'integrations/codex/skills/meeting-recall/SKILL.md',
  'integrations/codex/skills/meeting-record/SKILL.md',
  'integrations/codex/skills/meeting-summary/SKILL.md'
]);
export const webFiles = Object.freeze([
  'web/recorder.html', 'web/recorder.js', 'web/recorder.css', 'web/analysis.js',
  'web/brand/meeting-archive-mark.png'
]);
export const binaryFiles = Object.freeze([
  'Contents/MacOS/MeetingArchive', 'Contents/Helpers/node',
  'Contents/Helpers/codex', 'Contents/Helpers/analysis-credentials',
  ...['archivecap', 'archive-export', 'analysis-media', 'local-speech'].map(name => `Contents/Resources/runtime/.build/${name}`)
]);

// Changing one of these makes macOS treat the signed file as a new program.
const signingIdentifiers = {
  'Contents/MacOS/MeetingArchive': appIdentity.identifier,
  'Contents/Resources/runtime/.build/archivecap': 'local.meetingarchive.recorder',
  'Contents/Resources/runtime/.build/local-speech': 'local.meetingarchive.local-speech'
};
// Everything a hardened build may do beyond the default. macOS checks the
// microphone entitlement on the recorder and on the app responsible for it.
// Never add disable-library-validation, allow-dyld-environment-variables or
// get-task-allow: each lets other code run with the app's recording grants.
const signingEntitlements = {
  'Contents/MacOS/MeetingArchive': ['com.apple.security.device.audio-input'],
  'Contents/Resources/runtime/.build/archivecap': ['com.apple.security.device.audio-input'],
  'Contents/Helpers/node': ['com.apple.security.cs.allow-jit']
};

export function shippedFiles({ signed = true } = {}) {
  return [
    'Contents/Info.plist', 'Contents/Resources/LICENSE',
    'Contents/Resources/MeetingArchive.icns', 'Contents/Resources/build-info.json',
    'Contents/Resources/DISTRIBUTION.txt',
    ...['Node-LICENSE.txt', 'Node-runtime.lock.json', 'Codex-LICENSE.txt', 'Codex-NOTICE.txt', 'Codex-runtime.lock.json']
      .map(name => `Contents/Resources/Licenses/${name}`),
    ...binaryFiles,
    ...[...runtimeModules, ...mcpFiles, ...webFiles, 'tools/local-asr.py', 'tools/local-speech-model.lock.json'].map(name => `Contents/Resources/runtime/${name}`),
    ...integrationFiles.map(name => `Contents/Resources/${name}`),
    ...(signed ? ['Contents/_CodeSignature/CodeResources'] : [])
  ].sort();
}

export function validateBuildInformation(information, expectedVersion) {
  assert.equal(information.applicationName, appIdentity.name, 'Build metadata must use the public application name');
  assert.equal(information.bundleIdentifier, appIdentity.identifier, 'Bundle identity must preserve existing permissions and preferences');
  assert.match(information.version, /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/, 'Invalid release version');
  if (expectedVersion !== undefined) assert.equal(information.version, expectedVersion, 'Bundle and package.json versions differ; rebuild before packaging');
  assert.equal(information.architecture, 'arm64');
  assert.equal(information.minimumMacOS, '15.0');
  assert(['adhoc', 'local-identity', 'developer-id'].includes(information.signing?.kind), 'Unknown signing state');
  if (information.signing.kind === 'local-identity') assert.match(information.signing.certificateSHA1, /^[a-f0-9]{40}$/, 'A local identity must be recorded by its certificate');
  assert.equal(information.signing.notarization, 'not-submitted', 'This packager does not submit or claim notarization');
  assert.deepEqual([...information.runtimeModules].sort(), [...runtimeModules].sort(), 'Runtime modules differ from the explicit shipping policy');
  return information;
}

export function validateBundlePlist(plist, information) {
  assert.equal(plist.CFBundleIdentifier, appIdentity.identifier, 'Do not change the existing bundle identity during a display-name update');
  assert.equal(plist.CFBundleExecutable, appIdentity.executable, 'The internal executable keeps its compatible name');
  assert.equal(plist.CFBundleName, appIdentity.name);
  assert.equal(plist.CFBundleDisplayName, appIdentity.name);
  assert.equal(plist.CFBundleShortVersionString, information.version);
  assert.equal(plist.CFBundleVersion, information.version.split('-')[0]);
  assert.equal(plist.LSMinimumSystemVersion, information.minimumMacOS);
  assert.equal(plist.MeetingArchiveDistribution, information.signing.kind);
}

function designatedRequirement(output) {
  return /^#?\s*designated => (.+)$/m.exec(output)?.[1]?.trim();
}
// codesign prints an identifier without quotes when it is a single plain word.
function assertCertificateRequirement(requirements, identifier, information) {
  const suffix = ` and certificate leaf = H"${information.signing.certificateSHA1}"`;
  const designated = designatedRequirement(requirements);
  assert([`identifier "${identifier}"${suffix}`, `identifier ${identifier}${suffix}`].includes(designated),
    `${identifier} must be bound to its identifier and the signing certificate, not to: ${designated}`);
}
// A certificate requirement outlives the build, so without the hardened runtime
// a library injected into any later copy would inherit its grants.
function assertHardened(name, display) {
  assert.match(display, /^CodeDirectory .*\bflags=0x[0-9a-f]+\([^)]*\bruntime\b[^)]*\)/m, `${name} must be signed with the hardened runtime`);
}
export function validateBinarySignature(relative, { display, requirements, entitlements }, information) {
  if (information.signing.kind === 'adhoc') return;
  assertHardened(relative, display);
  assert.deepEqual([...entitlements.matchAll(/<key>([^<]+)<\/key>/g)].map(match => match[1]), signingEntitlements[relative] || [], `${relative} has unexpected entitlements`);
  // Every helper keeps the same requirement in the next build.
  if (information.signing.kind === 'local-identity') assertCertificateRequirement(requirements, signingIdentifiers[relative] || relative.split('/').at(-1), information);
}

export function validateAppSignature(display, requirements, information) {
  assert.match(display, /^Identifier=local\.meetingarchive\.app$/m, 'Signature must use the existing bundle identity');
  const cdhash = /^CDHash=([a-f0-9]{40})$/m.exec(display)?.[1];
  assert(cdhash, 'The final app signature must report a CDHash');
  if (information.signing.kind !== 'adhoc') assertHardened('The app', display);
  if (information.signing.kind === 'adhoc') {
    assert.match(display, /^Signature=adhoc$/m, 'Build metadata and actual signing type differ');
    // Ad-hoc grants are tied to this build. Do not replace the requirement with
    // a broad identifier-only rule to try to keep TCC/Keychain permissions.
    assert.equal(designatedRequirement(requirements), `cdhash H"${cdhash}"`, 'Ad-hoc signing must keep its build-specific designated requirement');
  } else if (information.signing.kind === 'local-identity') {
    assert.doesNotMatch(display, /^Signature=adhoc$/m, 'Build metadata and actual signing type differ');
    assertCertificateRequirement(requirements, appIdentity.identifier, information);
  } else {
    assert.match(display, /^Authority=Developer ID Application:/m, 'Developer ID metadata requires a real Developer ID signature');
  }
  return { cdhash, kind: information.signing.kind };
}

export function validateBundleContents(bundle, { signed = true, expectedVersion } = {}) {
  const expected = new Set(shippedFiles({ signed })), found = [];
  assert(fs.lstatSync(bundle).isDirectory(), 'App must be a real directory, not a symlink');
  const visit = directory => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolute = path.join(directory, entry.name), relative = path.relative(bundle, absolute).split(path.sep).join('/');
      assert(!entry.isSymbolicLink(), `Do not ship symbolic links inside the app: ${relative}`);
      if (entry.isDirectory()) {
        assert([...expected].some(file => file.startsWith(`${relative}/`)), `Unexpected bundle directory: ${relative}`);
        visit(absolute);
      } else {
        assert(entry.isFile() && expected.has(relative), `Unexpected bundle file: ${relative}`);
        found.push(relative);
      }
    }
  };
  visit(bundle);
  assert.deepEqual(found.sort(), [...expected].sort(), 'Required shipping files are missing');
  const information = validateBuildInformation(JSON.parse(fs.readFileSync(path.join(bundle, 'Contents/Resources/build-info.json'), 'utf8')), expectedVersion);
  return { files: found, information };
}
