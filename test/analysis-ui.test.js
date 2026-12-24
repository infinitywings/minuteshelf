const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Exercise the shipped event handlers with a small DOM, never a model service.
// Reject innerHTML so malicious model text cannot accidentally become markup.
class Element {
  constructor(tag = 'div') { Object.assign(this, { tagName: tag, children: [], dataset: {}, attrs: {}, value: '', checked: false, disabled: false, hidden: false, open: false, ownText: '', parentNode: null }); }
  get textContent() { return this.ownText + this.children.map(c => c.textContent).join(''); }
  set textContent(value) { this.replaceChildren(); this.ownText = String(value); }
  set innerHTML(_) { throw new Error('Unsafe innerHTML assignment'); }
  append(...nodes) { for (const node of nodes) { node.parentNode = this; this.children.push(node); } }
  replaceChildren(...nodes) { this.children = []; this.ownText = ''; this.append(...nodes); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  setAttribute(name, value) { this.attrs[name] = value; if (name === 'open') this.open = true; }
  closest(name) { for (let node = this; node; node = node.parentNode) if (node.tagName === name) return node; return null; }
  scrollIntoView() { this.scrolled = true; }
  async click() { if (!this.disabled) return this.onclick?.(); }
}
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
const state = (overrides = {}) => ({ settings: { tasks: {
  transcription: { provider: 'imported-transcript', model: '' }, vision: { provider: 'disabled', model: '' }, summary: { provider: 'anthropic-api', model: 'fixture-model' }
}}, jobs: [], recording: false, busy: false, ...overrides });
const preview = (overrides = {}) => ({ settingsRevision: 'revision-reviewed', reviewRevision: 'revision-reviewed', uploads: [{ task: 'summary', provider: 'anthropic-api', model: 'fixture-model', endpoint: 'https://api.example.test/v1', content: ['transcriptsAndNotes'], inputs: [{ kind: 'transcript', label: 'The transcript you paste' }, { kind: 'notes', label: 'Your notes' }] }], durationSeconds: 60, audioSources: ['microphone', 'system'], maxSelectedImages: 0, includeContext: false, transcriptImportRequired: true, limitations: ['Sparse frames can miss details.'], ...overrides });
const job = (overrides = {}) => ({ id: 'run-A', status: 'ready', stage: 'complete', createdAt: '2026-10-05T01:00:00Z', updatedAt: '2026-10-05T01:01:00Z', ...overrides });
const emptyResult = job => ({ job, summary: null, evidence: [] });
function harness(handler = request => { if (request.method === 'GET') return state(); throw new Error(`Unexpected ${request.url}`); }, { flushNotes = async () => {} } = {}) {
  const elements = new Map(), requests = [], intervals = [], navigation = [], native = [];
  const get = id => { if (!elements.has(id)) { const node = new Element(); node.id = id; elements.set(id, node); } return elements.get(id); };
  const find = (node, id) => node.id === id ? node : node.children.map(c => find(c, id)).find(Boolean);
  const document = { createElement: tag => new Element(tag), getElementById: id => [...elements.values()].map(node => find(node, id)).find(Boolean) || null };
  const window = { open() { throw new Error('Native UI should show screen evidence inline, not launch a new window'); } };
  const request = async (method, url, body) => { const item = { method, url, ...(body === undefined ? {} : { body: JSON.parse(JSON.stringify(body)) }) }; requests.push(item); return handler(item); };
  const context = vm.createContext({ $, document, window, console, TextEncoder, selected: null, view: 'meeting',
    api: url => request('GET', url), post: (url, body) => request('POST', url, body), flushNotes,
    setInterval(fn) { intervals.push(fn); }, updateList(id, _value, render) { render(get(id)); },
    artifactURL: (id, relative) => `/artifact/${id}/${relative}`, artifactLink(id, relative, label) { const a = new Element('a'); a.href = `/artifact/${id}/${relative}`; a.textContent = label; return a; },
    seconds: number => `${number}s`, selectMeetingTab(tab) { navigation.push({ tab }); }, async seek(time, playing) { navigation.push({ time, playing }); },
    async jumpToSource(evidence) { navigation.push({ source: evidence.source, startMs: evidence.startMs }); }, showMessage(message) { get('message').textContent = message; },
    sendNativeCommand(command, tab) { native.push(tab ? `${command}:${tab}` : command); return true; }
  });
  function $(id) { return get(id); }
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../web/analysis.js'), 'utf8'), context);
  context.window.meetingAnalysis.setAvailable(true);
  return { get, requests, context, navigation, native, async open(id) { context.selected = id; window.meetingAnalysis.open(id); await tick(); }, poll: () => intervals[0](), all(node) { return [node, ...node.children.flatMap(c => this.all(c))]; } };
}

test('opening analysis only reads status; upload preview and confirmation are separate actions', async () => {
  let running = false;
  const ui = harness(({ method, url }) => {
    if (method === 'GET') return url.endsWith('/analysis/run-new') ? emptyResult(job({ id: 'run-new' })) : state();
    if (url.endsWith('/analysis-preview')) return preview();
    running = true; return job({ id: 'run-new' });
  });
  await ui.open('A'); assert.equal(ui.requests.filter(r => r.method === 'POST').length, 0);
  ui.get('analysis-transcript').value = 'A transcript'; ui.get('analysis-context').checked = false;
  await ui.get('analysis-start').click();
  assert.equal(running, false); assert.equal(ui.get('analysis-review').open, true);
  assert.match(ui.get('analysis-review-details').textContent, /api\.example\.test/);
  assert.match(ui.get('analysis-review-details').textContent, /- The transcript you paste\n- Your notes/);
  assert.match(ui.get('analysis-review-details').textContent, /Meeting brief and documents: excluded/);
  ui.get('analysis-transcript').value = 'Unreviewed edit';
  await ui.get('analysis-review-confirm').click();
  const starts = ui.requests.filter(r => r.method === 'POST' && r.url.endsWith('/analysis'));
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].body, { includeContext: false, transcript: 'A transcript', reviewRevision: 'revision-reviewed' });
  assert.equal(ui.get('analysis-review').open, false);
});

test('cancelled review never starts analysis or uploads a recording', async () => {
  const ui = harness(({ method }) => method === 'GET' ? state() : preview()); await ui.open('A');
  ui.get('analysis-transcript').value = 'Words'; await ui.get('analysis-start').click(); await ui.get('analysis-review-cancel').click();
  await ui.get('analysis-review-confirm').click();
  assert.equal(ui.get('analysis-review').open, false);
  assert.equal(ui.requests.some(r => r.method === 'POST' && r.url.endsWith('/analysis')), false);
});

test('failed start remains visible and can be retried from the same review', async () => {
  const ui = harness(({ method, url }) => {
    if (method === 'GET') return state();
    if (url.endsWith('/analysis-preview')) return preview();
    throw new Error('Save the API key in Settings first.');
  });
  await ui.open('A'); ui.get('analysis-transcript').value = 'Words'; await ui.get('analysis-start').click();
  await ui.get('analysis-review-confirm').click();
  assert.match(ui.get('analysis-state').textContent, /Save the API key/);
  assert.equal(ui.get('analysis-review-confirm').disabled, false); assert.equal(ui.get('analysis-review').open, true);
});

test('a late status response cannot replace another meeting', async () => {
  const late = deferred();
  const ui = harness(({ url }) => url.includes('/A/') ? late.promise : state({ settingsError: 'Current B settings' }));
  await ui.open('A'); await ui.open('B'); late.resolve(state({ settingsError: 'Stale A' })); await tick(); await ui.poll();
  assert.equal(ui.get('analysis-state').textContent, 'Current B settings');
});

test('a late result response cannot inject the old meeting summary into the new meeting', async () => {
  const late = deferred(), old = job();
  const ui = harness(({ url }) => url.endsWith('/A/analysis/run-A') ? late.promise : url.endsWith('/A/analysis') ? state({ jobs: [old] }) : state());
  await ui.open('A'); await ui.open('B');
  late.resolve({ job: old, summary: { overview: [{ text: 'STALE PRIVATE A', evidence_refs: [] }] }, evidence: [] }); await tick(); await ui.poll();
  assert.equal(ui.get('analysis-summary').textContent.includes('STALE PRIVATE A'), false);
  assert.equal(ui.get('analysis-result').hidden, true);
});

test('a late upload preview is ignored after meeting navigation', async () => {
  const late = deferred(), ui = harness(({ method }) => method === 'GET' ? state() : late.promise);
  await ui.open('A'); ui.get('analysis-transcript').value = 'A words';
  const opening = ui.get('analysis-start').click(); await tick(); await ui.open('B'); late.resolve(preview()); await opening;
  assert.equal(ui.get('analysis-review').open, false);
  assert.equal(ui.requests.some(r => r.method === 'POST' && r.url.endsWith('/analysis')), false);
});

test('navigation during a pending note save cancels the original review action', async () => {
  const saved = deferred(), ui = harness(({ method }) => method === 'GET' ? state() : preview({ transcriptImportRequired: false }), { flushNotes: () => saved.promise });
  await ui.open('A'); const opening = ui.get('analysis-start').click(); await tick(); await ui.open('B');
  saved.resolve(); await opening;
  assert.equal(ui.requests.some(r => r.method === 'POST'), false, 'A delayed action from A must not begin a review for B');
  assert.equal(ui.get('analysis-review').open, false);
});

test('a rejected old preview cannot overwrite the new meeting status', async () => {
  const late = deferred(), ui = harness(({ method }) => method === 'GET' ? state({ settingsError: 'B current status' }) : late.promise);
  await ui.open('A'); ui.get('analysis-transcript').value = 'Words'; const opening = ui.get('analysis-start').click(); await tick();
  await ui.open('B'); late.reject(new Error('A request rejected')); await opening;
  assert.equal(ui.get('analysis-state').textContent, 'B current status');
});

test('a completed old start request cannot close a new meeting review', async () => {
  const oldStart = deferred();
  const ui = harness(({ method, url }) => method === 'GET' ? state() : url.endsWith('/analysis-preview') ? preview() : oldStart.promise);
  await ui.open('A'); ui.get('analysis-transcript').value = 'A words'; await ui.get('analysis-start').click();
  const starting = ui.get('analysis-review-confirm').click(); await tick(); await ui.open('B');
  ui.get('analysis-transcript').value = 'B words'; await ui.get('analysis-start').click();
  assert.equal(ui.get('analysis-review').open, true); oldStart.resolve(job()); await starting;
  assert.equal(ui.get('analysis-review').open, true, 'A response must not dismiss B consent');
});

test('retry reviews the exact run and sends the reviewed scope revision', async () => {
  const failed = job({ status: 'failed', error: 'Quota exhausted.' });
  const ui = harness(({ method, url }) => {
    if (method === 'GET') return url.endsWith('/run-A') ? emptyResult(failed) : state({ jobs: [failed] });
    return url.endsWith('/analysis-preview') ? preview() : failed;
  });
  await ui.open('A'); ui.get('analysis-transcript').value = 'Retry transcript'; ui.get('analysis-context').checked = false;
  assert.match(ui.get('analysis-jobs').textContent, /Quota exhausted/);
  const retry = ui.all(ui.get('analysis-jobs')).find(node => node.textContent === 'Retry'); assert.ok(retry); await retry.click();
  assert.equal(ui.get('analysis-review-confirm').textContent, 'Retry analysis'); await ui.get('analysis-review-confirm').click();
  const start = ui.requests.find(r => r.method === 'POST' && r.url.endsWith('/analysis'));
  assert.deepEqual(start.body, { includeContext: false, transcript: 'Retry transcript', retryRunId: 'run-A', reviewRevision: 'revision-reviewed' });
});

test('model output and evidence are rendered as text; audio citations retain their source and time', async () => {
  const ready = job(), malicious = '<img src=x onerror="window.pwned=true">';
  const ui = harness(({ url }) => url.endsWith('/run-A') ? { job: ready, summary: {
    overview: [{ text: malicious, evidence_refs: ['t1', 'unknown'] }], actionItems: [{ text: 'Action', owner: malicious, deadline: null, evidence_refs: ['t1'] }]
  }, evidence: [{ id: 't1', kind: 'transcript', text: malicious, source: 'system', startMs: 5000, endMs: 8000, timingAccuracy: 'chunk-boundary' }] } : state({ jobs: [ready] }));
  await ui.open('A'); assert.ok(ui.get('analysis-summary').textContent.includes(malicious)); assert.ok(ui.get('analysis-evidence').textContent.includes(malicious));
  assert.equal(ui.context.window.pwned, undefined);
  assert.equal(ui.all(ui.get('analysis-summary')).filter(n => n.tagName === 'img').length, 0);
  const play = ui.all(ui.get('analysis-summary')).find(node => node.tagName === 'button'); await play.click();
  assert.deepEqual(ui.navigation, [{ source: 'system', startMs: 5000 }]);
  assert.match(play.textContent, /^Jump to source/);
});

test('screen evidence opens its inline details without creating a browser window', async () => {
  const ready = job(), frame = { id: 'v1', kind: 'visual', text: 'Visible table', sourceMs: 6000, startMs: 5000, endMs: 10000, framePath: 'outputs/run-A/frames/frame.jpg', title: 'Table' };
  const ui = harness(({ url }) => url.endsWith('/run-A') ? { job: ready, summary: { topics: [{ text: 'Table discussed', evidence_refs: ['v1'] }] }, evidence: [frame] } : state({ jobs: [ready] }));
  const details = new Element('details'); details.append(ui.get('analysis-evidence'));
  await ui.open('A');
  const button = ui.all(ui.get('analysis-summary')).find(node => node.tagName === 'button'); await button.click();
  const row = ui.all(ui.get('analysis-evidence')).find(node => node.id === 'evidence-v1');
  assert.equal(details.open, true); assert.equal(row.scrolled, true);
  assert.equal(ui.navigation.length, 0);
  assert.equal(ui.all(row).find(node => node.tagName === 'img').src, '/artifact/A/outputs/run-A/frames/frame.jpg');
});

test('meeting analysis opens native settings without starting a model download', async () => {
  const ui = harness(({ method, url }) => method === 'GET' ? state({ settings: { tasks: { transcription: { provider: 'local-qwen', model: 'fixture-local' } } } }) : {});
  await ui.open('A'); await ui.get('analysis-settings').click();
  assert.equal(ui.requests.some(r => r.method === 'POST'), false);
  assert.deepEqual(ui.native, ['settings:analysis'], 'the button asks for the Analysis tab');
  assert.equal(ui.get('analysis-review').open, false);
});

test('a removed speech option is reported once in the analysis status text', async () => {
  const ui = harness(() => state({ settingsNotice: 'The speech option saved earlier was removed.' }));
  await ui.open('A');
  assert.equal(ui.get('analysis-state').textContent, 'The speech option saved earlier was removed.');
});

test('analysis status shows provider names and readable stages instead of raw ids', async () => {
  const running = job({ id: 'run-B', status: 'processing', stage: 'prepare-media', progress: 0.4 });
  const ui = harness(({ method, url }) => url.endsWith('/run-B') ? emptyResult(running) : method === 'GET' ? state({ settings: { tasks: {
    transcription: { provider: 'local-qwen-ane', model: 'raymondchins/qwen3-asr-1.7b-coreml-ane' }, vision: { provider: 'disabled', model: '' }, summary: { provider: 'chatgpt-plan', model: 'gpt-fixture' } } },
    jobs: [running] }) : {});
  await ui.open('A');
  const models = ui.get('analysis-models').textContent;
  assert.equal(models, 'Speech: Local Qwen3-ASR (Neural Engine) · raymondchins/qwen3-asr-1.7b-coreml-ane  |  Screen: Off  |  Summary: Codex / ChatGPT plan · gpt-fixture');
  assert.match(ui.get('analysis-state').textContent, /^Preparing media · 40%/);
  assert.match(ui.get('analysis-jobs').textContent, /Running · Preparing media/);
});

// Batch 3: the review shows what each remote provider receives, is bound to
// the content it showed, and never suggests that Cancel stopped a sent request.
const summaryInputs = () => [
  { kind: 'transcript', label: 'Transcript' }, { kind: 'notes', label: 'Your notes' },
  { kind: 'screenDescriptions', label: 'Screen descriptions and extracted text', producedBy: 'local' },
  { kind: 'brief', label: 'Prepared brief', characters: 1234, preparedBy: { by: 'agent', agent: 'codex' }, updatedAt: '2026-12-05T10:00:00Z' },
  { kind: 'sourceLinks', label: 'Source titles and links', count: 3 },
  { kind: 'documents', label: 'Attached documents', documents: [{ id: 'd1', name: 'paper.pdf', textSent: true }, { id: 'd2', name: 'slides.pptx', textSent: false }] },
  { kind: 'futureKind', label: 'Something new' }];
const reviewedPreview = (overrides = {}) => preview({ settingsRevision: 'rev-1', reviewRevision: 'rev-1', includeContext: true, uploads: [
  { task: 'transcription', provider: 'stt-api', model: 'whisper-fixture', endpoint: 'https://stt.example.test/v1', content: ['audio'], inputs: [{ kind: 'audio', label: 'Recorded audio', sources: ['microphone'] }] },
  { task: 'vision', provider: 'chatgpt-plan', model: 'gpt-fixture', endpoint: null, content: ['images'], inputs: [{ kind: 'images', label: 'Screen images', maxImages: 60 }] },
  { task: 'summary', provider: 'anthropic-api', model: 'claude-fixture', endpoint: 'https://api.example.test/v1', content: ['transcriptsAndNotes', 'contextDocuments'], inputs: summaryInputs() }], ...overrides });

test('the review lists, per destination, every kind of content that leaves this Mac', async () => {
  const ui = harness(({ method }) => method === 'GET' ? state() : reviewedPreview());
  await ui.open('A'); ui.get('analysis-transcript').value = 'Words'; await ui.get('analysis-start').click();
  const details = ui.get('analysis-review-details').textContent;
  assert.match(details, /Speech: Speech-to-text API · whisper-fixture\nSent to https:\/\/stt\.example\.test\/v1\n- Recorded audio: microphone\n/);
  assert.match(details, /Screen: Codex \/ ChatGPT plan · gpt-fixture\nSent to the provider's managed connection\n- Up to 60 screen images\n/);
  assert.match(details, /Summary: Claude \/ Anthropic API · claude-fixture\nSent to https:\/\/api\.example\.test\/v1\n- Transcript\n- Your notes\n- Screen descriptions and extracted text, written on this Mac\n- Prepared brief \(1,234 characters\), prepared by Codex, .+\n- Source titles and links \(3\)\n- Attached documents: paper\.pdf\n- Not sent \(no readable text\): slides\.pptx\n- Something new/);
  for (const raw of ['transcriptsAndNotes', 'contextDocuments', 'futureKind', 'screenDescriptions', 'codex\n']) assert.equal(details.includes(raw), false, raw);
  assert.match(details, /Meeting brief and documents: included/);
  assert.match(fs.readFileSync(path.join(__dirname, '../web/recorder.html'), 'utf8'), /<input id="analysis-context" type="checkbox" checked> Include the meeting brief and attached documents<\/label>/, 'the switch names the brief it also controls');
});

test('confirmation sends the reviewed revision, and changed content reopens the review with what is now sent', async () => {
  let previews = 0, starts = 0;
  const ui = harness(({ method, url, body }) => {
    if (method === 'GET') return url.endsWith('/run-new') ? emptyResult(job({ id: 'run-new' })) : state();
    if (url.endsWith('/analysis-preview')) { previews++; return previews === 1 ? reviewedPreview() : reviewedPreview({ reviewRevision: 'rev-2', settingsRevision: 'rev-2', uploads: [{ ...reviewedPreview().uploads[2], inputs: [{ kind: 'brief', label: 'Prepared brief', characters: 99, preparedBy: { by: 'agent', agent: 'claude-code' }, updatedAt: null }] }] }); }
    starts++;
    if (body.reviewRevision === 'rev-1') throw Object.assign(new Error('Meeting content changed. Review what will be sent again.'), { status: 409 });
    return job({ id: 'run-new' });
  });
  await ui.open('A'); ui.get('analysis-transcript').value = 'Words'; await ui.get('analysis-start').click();
  await ui.get('analysis-review-confirm').click();
  const first = ui.requests.filter(r => r.method === 'POST' && r.url.endsWith('/analysis'))[0];
  assert.equal(first.body.reviewRevision, 'rev-1');
  assert.equal(previews, 2, 'the review is built again from the server');
  assert.equal(ui.get('analysis-review').open, true);
  assert.match(ui.get('analysis-review-error').textContent, /Meeting content changed/);
  assert.match(ui.get('analysis-review-details').textContent, /Prepared brief \(99 characters\), prepared by Claude Code/);
  assert.equal(ui.get('analysis-review-confirm').disabled, false);
  await ui.get('analysis-review-confirm').click();
  assert.equal(ui.requests.filter(r => r.method === 'POST' && r.url.endsWith('/analysis')).at(-1).body.reviewRevision, 'rev-2');
  assert.equal(starts, 2); assert.equal(ui.get('analysis-review').open, false);
});

test('while the start request is in flight the review cannot be cancelled and says the request was sent', async () => {
  const started = deferred();
  const ui = harness(({ method, url }) => method === 'GET' ? state() : url.endsWith('/analysis-preview') ? reviewedPreview() : started.promise);
  await ui.open('A'); ui.get('analysis-transcript').value = 'Words'; await ui.get('analysis-start').click();
  const confirming = ui.get('analysis-review-confirm').click(); await tick();
  assert.equal(ui.get('analysis-review-cancel').disabled, true);
  let prevented = false; ui.get('analysis-review').oncancel?.({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Escape does not close the review while the request is sent');
  assert.equal(ui.get('analysis-review').open, true);
  assert.match(ui.get('analysis-review-error').textContent, /The request has been sent/);
  started.reject(new Error('Save the API key in Settings first.')); await confirming;
  assert.equal(ui.get('analysis-review-cancel').disabled, false);
  assert.match(ui.get('analysis-review-error').textContent, /Save the API key/);
});

// A pasted transcript: the limits come from the server's upload review, the
// transcript itself is sent only with the confirmation, and long plain text
// is kept whole (the server splits it into lines).
const limits = { transcriptCharacters: 800000, segmentCharacters: 16000, requestBytes: 4 * 1024 * 1024 };
test('a pasted transcript over the limits the review reports is refused before analysis starts', async () => {
  const ui = harness(({ method }) => method === 'GET' ? state() : preview({ limits }));
  await ui.open('A');
  ui.get('analysis-transcript').value = 'a'.repeat(800001); ui.get('analysis-transcript').oninput();
  assert.equal(ui.get('analysis-transcript-limit').textContent, '800,001 characters.', 'before the first review the page knows no limit of its own');
  await ui.get('analysis-start').click();
  const previews = ui.requests.filter(r => r.method === 'POST' && r.url.endsWith('/analysis-preview'));
  assert.equal(previews.length, 1); assert.equal('transcript' in previews[0].body, false, 'the review request does not carry the transcript');
  assert.equal(ui.requests.some(r => r.method === 'POST' && r.url.endsWith('/analysis')), false);
  assert.equal(ui.get('analysis-review').open, false);
  assert.equal(ui.get('analysis-state').textContent, 'A pasted transcript can have at most 800,000 characters; this one has 800,001.');
  ui.get('analysis-transcript').oninput();
  assert.match(ui.get('analysis-transcript-limit').textContent, /^800,001 characters\. A pasted transcript can have at most 800,000 characters/, 'the field now names the limit');
  ui.get('analysis-transcript').value = JSON.stringify([{ text: 'x'.repeat(16001), startMs: 0, endMs: 1000 }]); ui.get('analysis-transcript').oninput();
  assert.match(ui.get('analysis-transcript-limit').textContent, /Transcript line 1 is longer than 16,000 characters\. Split it into shorter lines\./);
  const notLines = ui.get('analysis-transcript').value = JSON.stringify([{ text: 'x'.repeat(16001) }]); ui.get('analysis-transcript').oninput();
  assert.equal(ui.get('analysis-transcript-limit').textContent, `${notLines.length.toLocaleString('en-US')} characters.`, 'objects without times are text, as the service imports them');
  ui.get('analysis-transcript').value = JSON.stringify([{ text: 'x'.repeat(16001), startMs: 0, endMs: 1000 }]); ui.get('analysis-transcript').oninput();
  await ui.get('analysis-start').click();
  assert.equal(ui.requests.some(r => r.method === 'POST' && r.url.endsWith('/analysis')), false);
});

test('long plain text is kept whole: no warning in the field or the review, and it is sent as pasted', async () => {
  const ui = harness(({ method, url }) => method === 'GET' ? state() : url.endsWith('/analysis-preview') ? preview({ limits }) : job({ id: 'run-new' }));
  await ui.open('A'); ui.get('analysis-transcript').value = 'a'.repeat(20000); ui.get('analysis-transcript').oninput();
  await ui.get('analysis-start').click();
  assert.equal(ui.get('analysis-transcript-limit').textContent, '20,000 characters.');
  assert.match(ui.get('analysis-review-details').textContent, /Pasted transcript: 20,000 characters\.\n/);
  assert.doesNotMatch(ui.get('analysis-review-details').textContent + ui.get('analysis-transcript-limit').textContent, /16,000|cut|first/);
  await ui.get('analysis-review-confirm').click();
  assert.equal(ui.requests.find(r => r.method === 'POST' && r.url.endsWith('/analysis')).body.transcript.length, 20000);
  ui.get('analysis-transcript').value = ''; ui.get('analysis-transcript').oninput();
  assert.equal(ui.get('analysis-transcript-limit').textContent, 'Up to 800,000 characters. JSON segments up to 16,000 characters each.');
});

test('passages the transcriber flagged for review are marked where the result is read', async () => {
  const ready = job();
  const ui = harness(({ url }) => url.endsWith('/run-A') ? { job: ready, summary: { decisions: [{ text: 'Ship it', evidence_refs: ['t000002'] }] }, evidence: [
    { id: 't000001', kind: 'transcript', text: 'Fine.', source: 'system', startMs: 0, endMs: 1000 },
    { id: 't000002', kind: 'transcript', text: 'Ship it.', source: 'microphone', startMs: 1000, endMs: 2000, reviewRequired: true, reviewReason: 'The model reached its token limit in this window. Check the original audio.' }] } : state({ jobs: [ready] }));
  await ui.open('A');
  assert.match(ui.get('analysis-result-label').textContent, /1 passage needs review/);
  const rows = ui.all(ui.get('analysis-evidence')).filter(node => node.className === 'evidence-item');
  assert.doesNotMatch(rows[0].textContent, /Needs review/);
  assert.match(rows[1].textContent, /Needs review: The model reached its token limit in this window\. Check the original audio\./);
  const cite = ui.all(ui.get('analysis-summary')).find(node => node.tagName === 'button');
  assert.match(cite.textContent, /needs review$/);
});

// A line decoded with the meeting glossary may have had an ordinary word or
// name rewritten into a term (Cindy became SINDy), so it is marked.
test('transcript lines the glossary may have changed carry a glossary mark', async () => {
  const ready = job();
  const ui = harness(({ url }) => url.endsWith('/run-A') ? { job: ready, summary: null, evidence: [
    { id: 't000001', kind: 'transcript', text: 'Ask Cindy.', source: 'system', startMs: 0, endMs: 1000 },
    { id: 't000002', kind: 'transcript', text: 'Ask SINDy.', source: 'microphone', startMs: 1000, endMs: 2000, glossaryApplied: true }] } : state({ jobs: [ready] }));
  await ui.open('A');
  const rows = ui.all(ui.get('analysis-evidence')).filter(node => node.className === 'evidence-item');
  const mark = row => ui.all(row).find(node => node.className === 'evidence-glossary');
  assert.equal(mark(rows[0]), undefined);
  assert.equal(mark(rows[1]).textContent, 'Glossary');
  assert.match(mark(rows[1]).title, /glossary may have changed/i);
});

// A run that stopped after its transcript stage keeps a finished transcript.
// The page shows it, says how the run ended, and offers no notes download.
test('a run that failed after its transcript stage shows its transcript and the failure', async () => {
  const older = job({ id: 'run-old', createdAt: '2026-10-04T01:00:00Z' });
  const failed = job({ id: 'run-new', status: 'failed', stage: 'summary', completedStages: ['prepare-media', 'transcript', 'visual', 'context'], error: 'Quota exhausted.', createdAt: '2026-10-05T01:00:00Z' });
  const early = job({ id: 'run-early', status: 'failed', stage: 'transcript', completedStages: ['prepare-media'], error: 'No speech model.', createdAt: '2026-10-06T01:00:00Z' });
  const ui = harness(({ url }) => url.endsWith('/run-new') ? { job: failed, summary: null, evidence: [], transcript: [
    { id: 't000001', text: 'We ship on Friday.', source: 'microphone', startMs: 0, endMs: 2000, timingAccuracy: 'pause-window' },
    { id: 't000002', text: 'Maybe.', source: 'system', startMs: 2000, endMs: 3000, reviewRequired: true, reviewReason: 'Check the original audio.' }] }
    : url.endsWith('/run-old') ? { job: older, summary: { overview: [{ text: 'Old notes', evidence_refs: [] }] }, evidence: [] } : state({ jobs: [early, failed, older] }));
  await ui.open('A');
  assert.ok(ui.requests.some(r => r.url.endsWith('/analysis/run-new')), 'the newest run with a finished transcript is shown, not an older ready one or a run without a transcript');
  assert.equal(ui.get('analysis-result').hidden, false);
  assert.match(ui.get('analysis-result-label').textContent, /· Failed during Writing notes: Quota exhausted\. The transcript finished before this; no notes were written\. 1 passage needs review/);
  assert.equal(ui.get('analysis-download').hidden, true);
  const rows = ui.all(ui.get('analysis-evidence')).filter(node => node.className === 'evidence-item');
  assert.equal(rows.length, 2); assert.match(rows[0].textContent, /We ship on Friday\./); assert.match(rows[1].textContent, /Needs review/);
  assert.equal(ui.get('analysis-summary').children.length, 0);
});

// ui 72: evidence rows name what they are in words; the reference id, which
// the downloaded summary cites, stays at the end. Unknown ids are never shown raw.
test('evidence rows and unknown values are labelled in words', async () => {
  const ready = job({ status: 'mystery' });
  const ui = harness(({ url }) => url.endsWith('/run-A') ? { job: ready, summary: null, evidence: [
    { id: 't000001', kind: 'transcript', text: 'Hello', source: 'system', startMs: 5000, endMs: 8000, timingAccuracy: 'chunk-boundary' },
    { id: 't000002', kind: 'transcript', text: 'Pasted', source: 'imported', startMs: 0, endMs: 60000, timingAccuracy: 'whole-meeting-import' },
    { id: 'n000001', kind: 'user-note', text: 'My note', startMs: null, endMs: null },
    { id: 'b000001', kind: 'background', text: 'Brief', provenance: { contextPack: true } },
    { id: 'b000002', kind: 'background', text: 'Paper', provenance: { path: 'documents/x/paper.pdf' } }] }
    : state({ jobs: [ready], settings: { tasks: { transcription: { provider: 'future-asr', model: '' }, vision: { provider: 'disabled', model: '' }, summary: { provider: 'disabled', model: '' } } } }));
  await ui.open('A');
  const heads = ui.all(ui.get('analysis-evidence')).filter(node => node.tagName === 'strong').map(node => node.textContent);
  assert.deepEqual(heads, ['Transcript · System audio · 5s–8s · Approximate time · t000001', 'Transcript · Pasted transcript · Time unknown · t000002',
    'My notes · n000001', 'Prepared background · b000001', 'Background document · b000002']);
  const buttons = ui.all(ui.get('analysis-evidence')).filter(node => node.tagName === 'button').map(node => node.textContent);
  assert.equal(buttons.includes('Source n000001'), false); assert.ok(buttons.includes('Show source'));
  assert.match(ui.get('analysis-models').textContent, /^Speech: Unknown provider/);
  assert.match(ui.get('analysis-result-label').textContent, /Status unavailable/);
});

test('the review names a context pack that cannot be used and what that means', async () => {
  const ui = harness(({ method, url }) => method === 'POST' && url.endsWith('/analysis-preview')
    ? { uploads: [], durationSeconds: 60, audioSources: ['microphone'], maxSelectedImages: 0, includeContext: true, limitations: [], settingsRevision: 'r', reviewRevision: 'r',
        contextPack: { error: 'glossary[1].term repeats an earlier term.', effect: 'MinuteShelf uses none of the pack.' } }
    : state());
  await ui.open('A'); await ui.get('analysis-start').click(); await tick();
  assert.match(ui.get('analysis-review-details').textContent, /^Meeting context cannot be used: glossary\[1\]\.term repeats an earlier term\. MinuteShelf uses none of the pack\./);
});

// The operator can stop at the transcript, and a run that cannot finish is refused in the review.
const missingCodex = { tasks: ['vision', 'summary'], provider: 'chatgpt-plan', message: 'Codex is not connected. Connect it in Settings → Analysis.' };
const dualPreview = (overrides = {}) => reviewedPreview({ scope: 'full', transcriptImportRequired: false, blocked: [],
  transcriptOnly: preview({ scope: 'transcript', reviewRevision: 'rev-t', uploads: [], transcriptImportRequired: false, blocked: [] }), ...overrides });
test('a missing connection is named in the review; only the transcript-only run can start', async () => {
  const done = job({ id: 'run-t', scope: 'transcript', completedStages: ['prepare-media', 'transcript'], warnings: ['Synthetic speech note.'] });
  let jobs = [];
  const ui = harness(({ method, url }) => {
    if (method === 'GET') return url.endsWith('/run-t') ? { job: done, summary: null, evidence: [], transcript: [{ id: 't000001', text: 'We ship on Friday.', source: 'system', startMs: 0, endMs: 2000 }] } : state({ jobs });
    if (url.endsWith('/analysis-preview')) return dualPreview({ blocked: [missingCodex] });
    jobs = [done]; return done;
  });
  await ui.open('A'); await ui.get('analysis-start').click();
  const details = ui.get('analysis-review-details').textContent;
  assert.match(details, /^The full analysis cannot start yet:\n- Screen and Summary: Codex is not connected\. Connect it in Settings → Analysis\./);
  assert.match(details, /Transcript only\nTranscribes the recording and stops\..*sends no images, notes, brief or documents\.\nNothing is sent to a cloud model\./);
  assert.equal(ui.get('analysis-review-confirm').disabled, true); assert.equal(ui.get('analysis-review-transcript').hidden, false); assert.equal(ui.get('analysis-review-transcript').disabled, false);
  await ui.get('analysis-review-transcript').click();
  const starts = ui.requests.filter(r => r.method === 'POST' && r.url.endsWith('/analysis'));
  assert.deepEqual(starts.map(r => r.body), [{ scope: 'transcript', transcript: '', reviewRevision: 'rev-t' }]);
  assert.equal(ui.get('analysis-review').open, false);
  assert.equal(ui.get('analysis-result-heading').textContent, 'Transcript');
  assert.match(ui.get('analysis-result-label').textContent, /· Ready\. Transcript only, as you chose: no notes were written/);
  assert.doesNotMatch(ui.get('analysis-result-label').textContent, /Failed|incomplete/);
  assert.equal(ui.get('analysis-download').hidden, true); assert.match(ui.get('analysis-evidence').textContent, /We ship on Friday/);
  assert.equal(ui.get('analysis-evidence-section').open, true); assert.match(ui.get('analysis-summary').textContent, /Synthetic speech note/);
});
test('with every connection in place both runs can start, and a retry offers only its own', async () => {
  const failed = job({ status: 'failed', error: 'Quota exhausted.' });
  const ui = harness(({ method, url, body }) => method === 'GET' ? url.endsWith('/run-A') ? emptyResult(failed) : state({ jobs: [failed] }) : dualPreview(body.retryRunId ? { transcriptOnly: null } : {}));
  await ui.open('A'); await ui.get('analysis-start').click();
  assert.equal(ui.get('analysis-review-confirm').disabled, false); assert.equal(ui.get('analysis-review-transcript').disabled, false);
  assert.doesNotMatch(ui.get('analysis-review-details').textContent, /cannot start/i);
  await ui.get('analysis-review-cancel').click();
  await ui.all(ui.get('analysis-jobs')).find(node => node.textContent === 'Retry').click();
  assert.equal(ui.get('analysis-review-transcript').hidden, true);
});
test('a connection lost after the review reopens it with the reason and keeps the full run disabled', async () => {
  let previews = 0;
  const ui = harness(({ method, url }) => { if (method === 'GET') return state(); if (url.endsWith('/analysis-preview')) return dualPreview(previews++ ? { blocked: [missingCodex] } : {}); throw Object.assign(new Error('Nothing was started. Codex is not connected.'), { status: 409 }); });
  await ui.open('A'); await ui.get('analysis-start').click(); await ui.get('analysis-review-confirm').click();
  assert.equal(ui.get('analysis-review').open, true); assert.match(ui.get('analysis-review-error').textContent, /Nothing was started/);
  assert.equal(ui.get('analysis-review-confirm').disabled, true); assert.equal(ui.get('analysis-review-cancel').disabled, false);
});
