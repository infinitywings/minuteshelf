const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ArchiveStore } = require('../server/archive-store');
const { defaults } = require('../server/archive-config');
const { ProjectStore } = require('../server/project-store');
const { createRecorderServer } = require('../server/index');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-context-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const archives = new ArchiveStore(root);
  const make = title => {
    const m = archives.create({ window: { id: 1, app: 'Fixture', title: 'Synthetic' }, microphone: false, systemAudio: false }, defaults.recording, title);
    m.status = 'failed'; archives.save(m); return m;
  };
  return { root, archives, m: make('第一次讨论'), m2: make('第二次讨论') };
}
test('local projects group multiple meetings; moving a meeting changes only its membership', t => {
  const { root, archives, m, m2 } = fixture(t), projects = new ProjectStore(root, archives);
  archives.notes(m.id, '先前提出方案 A'); archives.notes(m2.id, '仍需核查，不能当作已完成');
  const p = projects.create({ name: '实验项目' }), other = projects.create({ name: '另一项目' });
  projects.assign(m.id, p.id); projects.assign(m2.id, p.id);
  const overview = projects.overview(p.id);
  assert.equal(overview.meetingCount, 2); assert.equal(overview.rollupStatus, 'not_implemented');
  assert.equal(overview.meetings[0].noteRef.meetingId, m.id); assert.equal(overview.meetings[1].notes, '仍需核查，不能当作已完成');
  assert.equal(new ProjectStore(root, archives).assignment(m.id), p.id);
  projects.assign(m.id, other.id); assert.equal(projects.overview(p.id).meetingCount, 1);
  assert.equal(archives.manifest(m.id).title, '第一次讨论'); assert.equal(archives.meeting(m.id).notes, '先前提出方案 A');
  projects.assign(m.id, null); assert.equal(projects.assignment(m.id), null);
  assert.throws(() => projects.assign(m.id, 'not-a-project'));
  assert.throws(() => projects.create({ name: ' ' }));
  fs.writeFileSync(projects.file, '{invalid');
  assert.throws(() => projects.create({ name: '不能覆盖损坏清单' }), /damaged/);
  assert.equal(fs.readFileSync(projects.file, 'utf8'), '{invalid');
});

test('a damaged project meeting stays visible without blocking healthy meetings or context export', async t => {
  const { root, archives, m, m2 } = fixture(t), projects = new ProjectStore(root, archives);
  const p = projects.create({ name: '包含损坏记录的项目' });
  projects.assign(m.id, p.id); projects.assign(m2.id, p.id); archives.notes(m2.id, '可读笔记');
  const manifestFile = path.join(archives.dir(m.id), 'manifest.json'); fs.writeFileSync(manifestFile, '{invalid');
  const runtime = createRecorderServer({ dataDir: root, store: archives, projects, config: defaults, token: 'project-test' });
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => runtime.server.close(resolve)));
  const base = `http://127.0.0.1:${runtime.server.address().port}`, headers = { Authorization: 'Bearer project-test' };
  for (const route of ['/api/meetings', `/api/projects/${p.id}`, `/api/projects/${p.id}/analysis-context`]) {
    const response = await fetch(base + route, { headers }); assert.equal(response.status, 200);
    const result = await response.json(), meetings = Array.isArray(result) ? result : result.meetings;
    const bad = meetings.find(item => item.id === m.id), good = meetings.find(item => item.id === m2.id);
    assert.equal(bad.status, 'unavailable'); assert.equal(bad.archiveError.code, 'MANIFEST_INVALID');
    assert.equal(good.notes ?? good.notesPreview, '可读笔记');
    if (route.endsWith('analysis-context')) { assert.equal(bad.background, null); assert.equal(bad.noteRef, null); }
  }
  assert.equal(fs.readFileSync(manifestFile, 'utf8'), '{invalid');
});

test('a project file written by an older version that carries an external link is read and written back without it', t => {
  const { root, archives, m } = fixture(t), projects = new ProjectStore(root, archives);
  const p = projects.create({ name: '旧项目' });
  const legacy = JSON.parse(fs.readFileSync(projects.file, 'utf8')); legacy.projects[0].rkaProjectId = 'prj_legacy';
  fs.writeFileSync(projects.file, JSON.stringify(legacy));
  const reopened = new ProjectStore(root, archives);
  assert.equal(reopened.get(p.id).name, '旧项目'); assert.equal('rkaProjectId' in reopened.get(p.id), false);
  assert.equal('rkaProjectId' in reopened.list()[0], false);
  reopened.update(p.id, { description: '更新', rkaProjectId: 'prj_other' }); reopened.assign(m.id, p.id);
  assert.doesNotMatch(fs.readFileSync(projects.file, 'utf8'), /rkaProjectId|prj_legacy|prj_other/);
  assert.doesNotMatch(fs.readFileSync(path.join(archives.dir(m.id), 'project.json'), 'utf8'), /rkaProjectId/);
});

test('authenticated HTTP project and meeting context exports contain only imported documents', async t => {
  const { root, archives, m, m2 } = fixture(t);
  const runtime = createRecorderServer({ dataDir: root, store: archives, config: defaults, token: 'context-test' });
  await new Promise(resolve => runtime.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { runtime.server.close(resolve); runtime.server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${runtime.server.address().port}`;
  const call = async (target, method = 'GET', value) => {
    const response = await fetch(`${base}${target}`, { method, headers: { Authorization: 'Bearer context-test', 'Content-Type': 'application/json' }, body: value ? JSON.stringify(value) : undefined })
    return { status: response.status, headers: response.headers, data: await response.json() };
  };
  assert.equal((await fetch(`${base}/api/projects`)).status, 401);
  assert.equal((await call('/api/status')).status, 200);
  const p = (await call('/api/projects', 'POST', { name: '汇总项目' })).data;
  for (const id of [m.id, m2.id]) assert.equal((await call(`/api/meetings/${id}/project`, 'PUT', { projectId: p.id })).status, 200);
  const rollup = await call(`/api/projects/${p.id}/analysis-context`);
  assert.equal(rollup.status, 200); assert.equal(rollup.data.meetings.length, 2);
  assert.match(rollup.headers.get('content-disposition'), /^attachment; filename="project-context-/);
  const meetingExport = await call(`/api/meetings/${m.id}/analysis-context`);
  assert.equal(meetingExport.status, 200); assert.deepEqual(meetingExport.data.documents, []);
  assert.match(meetingExport.headers.get('content-disposition'), /^attachment; filename="meeting-context-/);
  assert.deepEqual(rollup.data.meetings[0].background.documents, []);
  assert.equal(rollup.data.rollupStatus, 'not_implemented');
  assert.equal((await call(`/api/meetings/${m.id}/rka-context`)).status, 404);
});
