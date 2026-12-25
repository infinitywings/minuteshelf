'use strict';
(() => {
  let available = false, meetingId = null, state = null, polling = false, generation = 0, resultSignature = '', review = null, runSelection = null, submitting = false;
  const names = { transcription: 'Speech', vision: 'Screen', summary: 'Summary' };
  // Display names for every id the analysis service can return. Provider
  // titles match Settings → Analysis. An unknown id is shown as it is.
  const displayNames = {
    provider: { disabled: 'Off', 'local-qwen-ane': 'Local Qwen3-ASR (Neural Engine)', 'local-qwen': 'Local Qwen3-ASR (MLX)', 'stt-api': 'Speech-to-text API',
      'imported-transcript': 'Existing transcript', 'chatgpt-plan': 'Codex / ChatGPT plan', 'openai-compatible': 'OpenAI-compatible Chat Completions',
      'anthropic-api': 'Claude / Anthropic API', 'claude-agent-sdk': 'Claude Code / Agent SDK', 'local-service': 'Local model service' },
    stage: { queued: 'Waiting', 'prepare-media': 'Preparing media', transcript: 'Transcribing speech', visual: 'Reading the screen', context: 'Gathering context', summary: 'Writing notes', complete: 'Complete' },
    status: { queued: 'Queued', processing: 'Running', ready: 'Ready', paused: 'Paused', failed: 'Failed', interrupted: 'Interrupted' },
    audioSource: { microphone: 'Microphone', system: 'System audio' }
  };
  const unknownNames = { provider: 'Unknown provider', stage: 'Processing', status: 'Status unavailable', audioSource: 'Audio' };
  const nameOf = (kind, id) => displayNames[kind][id] || unknownNames[kind];
  // Evidence in words; its reference id, which the summary cites, stays last.
  const timingNames = { 'whole-meeting-import': 'Time unknown', 'ASR-estimated': 'Approximate time', 'asr-estimate': 'Approximate time', 'chunk-boundary': 'Approximate time', 'pause-window': 'Approximate time' };
  function evidenceLabel(item) {
    const kind = item.kind === 'transcript' ? 'Transcript' : item.kind === 'visual' ? 'Screen' : item.kind === 'user-note' ? 'My notes' : item.kind === 'background' ? (item.provenance?.contextPack ? 'Prepared background' : 'Background document') : 'Evidence';
    const source = item.kind === 'transcript' ? { microphone: 'Microphone', system: 'System audio', imported: 'Pasted transcript' }[item.source] : '';
    const timing = timingNames[item.timingAccuracy];
    const span = item.kind === 'transcript' && timing !== 'Time unknown' && Number.isFinite(item.startMs) && Number.isFinite(item.endMs) ? `${seconds(item.startMs / 1000)}–${seconds(item.endMs / 1000)}` : '';
    return [kind, source, span, timing, item.id].filter(Boolean).join(' · ');
  }
  const agentNames = { 'claude-code': 'Claude Code', codex: 'Codex' };
  const when = iso => { const date = new Date(iso); return iso && !Number.isNaN(date.getTime()) ? date.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : ''; };
  // One line per kind of content a remote provider receives, from the
  // server's `inputs`: what leaves this Mac, in plain words.
  function inputLines(input, preview) {
    if (input.kind === 'audio') return [`Recorded audio: ${(input.sources || preview.audioSources).map(source => nameOf('audioSource', source).toLowerCase()).join(' and ') || 'all recorded sources'}`];
    if (input.kind === 'images') return [`Up to ${input.maxImages} screen images`];
    if (input.kind === 'screenDescriptions') return [`Screen descriptions and extracted text, ${input.producedBy === 'remote' ? 'written by the screen provider' : 'written on this Mac'}`];
    if (input.kind === 'brief') {
      const by = input.preparedBy?.by === 'operator' ? 'written by you' : `prepared by ${agentNames[input.preparedBy?.agent] || 'an agent'}`, date = when(input.updatedAt);
      return [`Prepared brief (${Number(input.characters || 0).toLocaleString('en-US')} characters), ${by}${date ? `, ${date}` : ''}`];
    }
    if (input.kind === 'sourceLinks') return [`Source titles and links (${input.count})`];
    if (input.kind === 'documents') {
      const sent = input.documents.filter(doc => doc.textSent).map(doc => doc.name), kept = input.documents.filter(doc => !doc.textSent).map(doc => doc.name);
      return [...(sent.length ? [`Attached documents: ${sent.join(', ')}`] : []), ...(kept.length ? [`Not sent (no readable text): ${kept.join(', ')}`] : [])];
    }
    return [input.label || 'Other meeting content'];
  }
  function uploadText(upload, preview) {
    return `${names[upload.task]}: ${nameOf('provider', upload.provider)}${upload.model ? ` · ${upload.model}` : ''}\n${upload.endpoint ? `Sent to ${upload.endpoint}` : 'Sent to the provider\'s managed connection'}\n${(upload.inputs || []).flatMap(input => inputLines(input, preview)).map(line => `- ${line}`).join('\n')}`;
  }
  // A pasted transcript is checked against the limits the server reports in
  // its upload review (`limits`): the characters it keeps, one JSON line, and
  // the size of the confirming request, which alone carries the transcript.
  // Plain text is kept whole: the server splits it into lines. Until the first
  // review the page knows no limit and only counts.
  let limits = null;
  const number = value => value.toLocaleString('en-US');
  function transcriptCheck(value, request = { includeContext: true, transcript: value }) {
    const count = `${number(value.length)} characters.`;
    if (!limits) return { count };
    if (value.length > limits.transcriptCharacters) return { count, error: `A pasted transcript can have at most ${number(limits.transcriptCharacters)} characters; this one has ${number(value.length)}.` };
    const bytes = new TextEncoder().encode(JSON.stringify(request)).length;
    if (bytes > limits.requestBytes) return { count, error: `The pasted transcript is too long to send: ${number(Math.round(bytes / 1024))} KB of the ${number(Math.round(limits.requestBytes / 1024))} KB one request can carry. Shorten it or paste part of the meeting.` };
    let segments = null;
    // Lines only as the service reads them: a list in which at least one object has text and times. Otherwise it is text.
    try { const parsed = JSON.parse(value); segments = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.segments) ? parsed.segments : null; } catch {}
    if (!segments?.some(line => typeof line?.text === 'string' && line.startMs !== undefined && line.endMs !== undefined)) segments = null;
    const long = (segments || []).findIndex(segment => typeof segment?.text === 'string' && segment.text.length > limits.segmentCharacters);
    if (long >= 0) return { count, error: `Transcript line ${long + 1} is longer than ${number(limits.segmentCharacters)} characters. Split it into shorter lines.` };
    return { count };
  }
  function renderTranscriptLimit() {
    const value = $('analysis-transcript').value, check = value ? transcriptCheck(value) : null;
    $('analysis-transcript-limit').textContent = check ? `${check.count}${check.error ? ` ${check.error}` : ''}`
      : limits ? `Up to ${number(limits.transcriptCharacters)} characters. JSON segments up to ${number(limits.segmentCharacters)} characters each.` : '';
  }
  $('analysis-transcript').oninput = renderTranscriptLimit;
  const labels = { overview: 'Overview', topics: 'Topics', decisions: 'Decisions', actionItems: 'Action items', openQuestions: 'Open questions', uncertainties: 'Uncertainties' };
  const text = (tag, value, className) => { const node = document.createElement(tag); node.textContent = value; if (className) node.className = className; return node; };
  const status = message => { $('analysis-state').textContent = message; };
  const guarded = action => async () => { const id = meetingId, revision = generation; try { await action(); } catch (error) { if (isCurrent(id, revision)) { status(error.message); if ($('analysis-review').open) $('analysis-review-error').textContent = error.message; } } };
  function isCurrent(id, revision) { return meetingId === id && selected === id && generation === revision; }
  // A run that failed, paused or was interrupted after its transcript stage
  // keeps a finished transcript; the newest such run or ready run is shown,
  // as the MCP server reads it.
  const stopped = job => ['failed', 'paused', 'interrupted'].includes(job.status);
  const hasTranscript = job => job.status === 'ready' || (stopped(job) && Array.isArray(job.completedStages) && job.completedStages.includes('transcript'));
  // A run the operator chose to end after its transcript: complete, without notes.
  const transcriptOnly = job => job.scope === 'transcript';
  async function poll() {
    if (!available || polling || !meetingId || selected !== meetingId || view !== 'meeting') return;
    const id = meetingId, revision = generation; polling = true;
    try {
      const value = await api(`/api/meetings/${id}/analysis`);
      if (!isCurrent(id, revision)) return;
      state = value; renderState();
      const chosen = value.jobs.find(job => job.id === runSelection) || value.jobs.find(hasTranscript) || value.jobs[0];
      if (chosen && resultSignature !== chosen.id + chosen.updatedAt) {
        const result = await api(`/api/meetings/${id}/analysis/${chosen.id}`);
        if (isCurrent(id, revision)) { renderResult(result); resultSignature = chosen.id + chosen.updatedAt; }
      }
    } catch (error) { if (isCurrent(id, revision)) status(error.message); }
    finally { polling = false; }
  }
  function renderState() {
    const tasks = state.settings?.tasks;
    $('analysis-models').textContent = tasks ? Object.entries(tasks).map(([task, config]) => `${names[task]}: ${nameOf('provider', config.provider)}${config.model ? ` · ${config.model}` : ''}`).join('  |  ') : '';
    $('analysis-import').hidden = tasks?.transcription.provider !== 'imported-transcript';
    const running = state.jobs.find(job => ['queued', 'processing'].includes(job.status));
    $('analysis-start').disabled = state.recording || Boolean(running) || state.installation?.status === 'installing';
    status(state.settingsError || (state.installation?.status === 'installing' ? state.installation.message : state.recording ? 'Save the recording before analysis. Background analysis pauses when a new recording starts.' : running ? `${nameOf('stage', running.stage)} · ${Math.round(running.progress * 100)}%${running.detail ? ` · ${running.detail}` : ''}` : state.installation?.message || state.settingsNotice || 'Analysis starts only when you confirm. Originals stay in this meeting’s folder.'));
    updateList('analysis-jobs', state.jobs, root => {
      root.replaceChildren();
      for (const job of state.jobs) {
        const row = document.createElement('div'); row.className = 'analysis-job';
        const caption = text('div', `${new Date(job.createdAt).toLocaleString()} · ${nameOf('status', job.status)} · ${nameOf('stage', job.stage)}${transcriptOnly(job) ? ' · Transcript only' : ''}`);
        if (job.error) caption.append(text('p', job.error, 'hint'));
        row.append(caption);
        const button = text('button', ['queued', 'processing'].includes(job.status) ? 'Pause' : 'View'); button.dataset.focusKey = job.id;
        button.onclick = guarded(async () => {
          if (['queued', 'processing'].includes(job.status)) { await post(`/api/meetings/${meetingId}/analysis-pause`, { runId: job.id }); await poll(); }
          else { runSelection = job.id; resultSignature = ''; await poll(); }
        });
        row.append(button);
        if (['paused', 'failed', 'interrupted'].includes(job.status)) {
          const retry = text('button', 'Retry'); retry.dataset.focusKey = `${job.id}/retry`; retry.disabled = state.recording || state.busy;
          retry.onclick = guarded(() => beginReview(job.id)); row.append(retry);
        }
        root.append(row);
      }
    }, 'analysis-start');
  }
  function evidenceButton(evidence) {
    const button = text('button', (evidence.kind === 'visual' ? `View screen · ${seconds(evidence.sourceMs / 1000)}` : Number.isFinite(evidence.startMs) ? `Jump to source · ${seconds(evidence.startMs / 1000)}` : 'Show source') + (evidence.reviewRequired ? ' · needs review' : ''), 'evidence-ref');
    button.onclick = guarded(async () => {
      const id = meetingId, revision = generation;
      const target = document.getElementById(`evidence-${evidence.id}`);
      if (evidence.kind === 'visual' && evidence.framePath) {
        target?.closest('details')?.setAttribute('open', ''); target?.scrollIntoView({ block: 'center' });
      } else if (Number.isFinite(evidence.startMs)) {
        try { await jumpToSource(evidence); }
        catch (error) { if (isCurrent(id, revision)) showMessage(error.message); throw error; }
      } else { target?.closest('details')?.setAttribute('open', ''); target?.scrollIntoView({ block: 'center' }); }
    });
    return button;
  }
  function renderResult(result) {
    // Evidence is written after the context stage; a run that stopped before
    // it still has its transcript.
    const items = result.evidence?.length ? result.evidence : (result.transcript || []).map(line => ({ ...line, kind: 'transcript' }));
    const evidence = new Map(items.map(item => [item.id, item]));
    $('analysis-result').hidden = !result.summary && !evidence.size;
    const flagged = [...evidence.values()].filter(item => item.reviewRequired).length, job = result.job, bare = transcriptOnly(job);
    // Without notes, the run's warnings have no summary to appear in.
    const notes = result.summary || (bare ? { uncertainties: (job.warnings || []).map(text => ({ text })) } : null);
    $('analysis-result-heading').textContent = bare ? 'Transcript' : 'Generated notes';
    if (bare) $('analysis-evidence-section').open = true;
    const ended = stopped(job) ? ` during ${nameOf('stage', job.stage)}${job.error ? `: ${/[.!?]$/.test(job.error) ? job.error : `${job.error}.`}` : '.'}${hasTranscript(job) && !bare ? ` The transcript finished before this; ${result.summary ? 'the notes may be incomplete.' : 'no notes were written.'}` : ''}` : bare && job.status === 'ready' ? '. Transcript only, as you chose: no notes were written and the screen was not read.' : '.';
    $('analysis-result-label').textContent = `${new Date(job.createdAt).toLocaleString()} · ${nameOf('status', job.status)}${ended} ${flagged ? `${flagged} ${flagged === 1 ? 'passage needs' : 'passages need'} review: the transcriber was unsure; check them against the audio. ` : ''}Check important claims against the original evidence.`;
    $('analysis-download').hidden = job.status !== 'ready' || bare;
    $('analysis-download').href = artifactURL(meetingId, `outputs/${result.job.id}/summary.md`);
    $('analysis-summary').replaceChildren();
    for (const [key, label] of Object.entries(labels)) {
      const items = notes?.[key] || []; if (!items.length) continue;
      const section = document.createElement('section'); section.append(text('h3', label));
      for (const item of items) {
        const row = text('p', item.text); section.append(row);
        if (key === 'actionItems') section.append(text('p', `Owner: ${item.owner || 'Unspecified'} · Due: ${item.deadline || 'Unspecified'}`, 'hint'));
        const refs = document.createElement('div'); refs.className = 'evidence-links';
        for (const ref of item.evidence_refs || []) if (evidence.has(ref)) refs.append(evidenceButton(evidence.get(ref)));
        section.append(refs);
      }
      $('analysis-summary').append(section);
    }
    $('analysis-evidence').replaceChildren();
    for (const item of evidence.values()) {
      const row = document.createElement('article'); row.id = `evidence-${item.id}`; row.className = 'evidence-item';
      row.append(text('strong', evidenceLabel(item)));
      // The glossary can turn an ordinary word or name into a term.
      if (item.glossaryApplied) { const mark = text('span', 'Glossary', 'evidence-glossary'); mark.title = 'The meeting glossary may have changed words in this line. Check names and terms against the audio.'; row.append(mark); }
      row.append(text('p', item.text), evidenceButton(item));
      if (item.reviewRequired) row.append(text('p', `Needs review: ${item.reviewReason || 'Check the original audio.'}`, 'evidence-flag'));
      if (item.framePath) { const img = document.createElement('img'); img.src = artifactURL(meetingId, item.framePath, true); img.alt = item.title || 'Selected meeting frame'; img.loading = 'lazy'; row.append(img); }
      if (item.provenance?.path) row.append(artifactLink(meetingId, item.provenance.path, 'Open context document'));
      $('analysis-evidence').append(row);
    }
  }
  async function beginReview(retryRunId) {
    if (!meetingId || selected !== meetingId) return;
    const id = meetingId, revision = generation;
    await flushNotes();
    if (!isCurrent(id, revision)) return;
    const scope = { includeContext: $('analysis-context').checked, ...(retryRunId ? { retryRunId } : {}) }, transcript = $('analysis-transcript').value;
    const preview = await post(`/api/meetings/${id}/analysis-preview`, scope);
    if (!isCurrent(id, revision)) return;
    if (preview.limits) { limits = preview.limits; renderTranscriptLimit(); }
    if (preview.transcriptImportRequired && !retryRunId && !transcript.trim()) throw new Error('Paste a transcript before analyzing.');
    const options = { ...scope, transcript, reviewRevision: preview.reviewRevision };
    const pasted = transcript.trim() ? transcriptCheck(transcript, options) : null;
    if (pasted?.error) throw new Error(pasted.error);
    review = { id, revision, options, pasted, preview }; renderReview(preview, retryRunId, pasted);
    $('analysis-review-error').textContent = '';
    if (!$('analysis-review').open) $('analysis-review').showModal();
    $('analysis-review').scrollTop = 0; // Opening focuses a button at the end; the review starts with why a run cannot start.
  }
  // What a transcript run does and sends, from its own preview.
  function transcriptText(preview) {
    return `Transcribes the recording and stops. It does not read the screen or write notes, and it sends no images, notes, brief or documents.\n${preview.uploads.length ? preview.uploads.map(upload => uploadText(upload, preview)).join('\n\n') : 'Nothing is sent to a cloud model.'}`;
  }
  const blockedText = blocked => (blocked || []).map(item => `- ${item.tasks.length ? `${item.tasks.map(task => names[task]).join(' and ')}: ` : ''}${item.message}`).join('\n');
  // A run that is blocked cannot be confirmed; nothing can while a request is sent.
  function enableReview() {
    const preview = review?.preview, only = preview?.transcriptOnly;
    $('analysis-review-confirm').disabled = submitting || Boolean(preview?.blocked?.length);
    $('analysis-review-transcript').disabled = submitting || !only || Boolean(only.blocked?.length);
    $('analysis-review-cancel').disabled = submitting;
  }
  function renderReview(preview, retryRunId, pasted) {
    const only = preview.transcriptOnly, scoped = preview.scope === 'transcript';
    // No full plan: the settings refuse it (the reason is in `blocked`) and only a transcript can be made.
    const planned = preview.reviewRevision !== null;
    const stopped = preview.blocked?.length ? `${scoped && planned ? 'This transcript' : 'The full analysis'} cannot start yet:\n${blockedText(preview.blocked)}\n\n` : '';
    const uploads = scoped && planned ? transcriptText(preview) : !planned ? '' : preview.uploads.length ? preview.uploads.map(upload => uploadText(upload, preview)).join('\n\n') : 'All selected analysis providers run locally. No meeting content will be sent to a cloud model.';
    // A context pack the app cannot read is named here, with what that means for this run.
    const pack = preview.contextPack?.error ? `Meeting context cannot be used: ${preview.contextPack.error}${preview.contextPack.effect ? ` ${preview.contextPack.effect}` : ''}\n\n` : '';
    const choice = only ? `Transcript only\n${only.blocked?.length ? `Cannot start yet:\n${blockedText(only.blocked)}\n` : ''}${transcriptText(only)}\n\n` : '';
    const plan = uploads && `${only ? 'Full analysis\n' : ''}${uploads}\n${scoped ? '' : `Selected images: at most ${preview.maxSelectedImages}\nMeeting brief and documents: ${preview.includeContext ? 'included' : 'excluded'}\n`}\n`;
    $('analysis-review-details').textContent = `${pack}${stopped}${plan}${choice}Duration: ${seconds(preview.durationSeconds)}\nAudio: ${preview.audioSources.map(source => nameOf('audioSource', source)).join(', ') || 'None'}\n\n${pasted ? `Pasted transcript: ${pasted.count}\n` : ''}${preview.limitations.join('\n')}`;
    enableReview();
    $('analysis-review-confirm').textContent = retryRunId ? 'Retry analysis' : 'Start analysis';
    $('analysis-review-confirm').onclick = guarded(() => confirmAnalysis());
    $('analysis-review-transcript').hidden = !only;
    $('analysis-review-transcript').onclick = guarded(() => confirmAnalysis('transcript'));
  }
  // Once sent, the request cannot be taken back from here: Cancel and Escape
  // wait for the answer. A 409 means the reviewed content or settings changed:
  // the review is built again and shown with the reason.
  async function confirmAnalysis(scope) {
    const pending = review; if (!pending || !isCurrent(pending.id, pending.revision)) { $('analysis-review').close(); return; }
    submitting = true; enableReview();
    const { transcript } = pending.options, options = scope === 'transcript' ? { scope, transcript, reviewRevision: pending.preview.transcriptOnly.reviewRevision } : pending.options;
    $('analysis-review-error').textContent = 'The request has been sent. Waiting for MinuteShelf to start the analysis…';
    try {
      const job = await post(`/api/meetings/${pending.id}/analysis`, options);
      if (!isCurrent(pending.id, pending.revision) || review !== pending) return;
      runSelection = job.id; review = null; submitting = false; $('analysis-review').close(); await poll();
    } catch (error) {
      if (error.status === 409 && isCurrent(pending.id, pending.revision) && review === pending) {
        const { includeContext, retryRunId } = pending.options;
        const preview = await post(`/api/meetings/${pending.id}/analysis-preview`, { includeContext, ...(retryRunId ? { retryRunId } : {}) });
        if (!isCurrent(pending.id, pending.revision) || review !== pending) return;
        review = { ...pending, preview, options: { ...pending.options, reviewRevision: preview.reviewRevision } }; renderReview(preview, retryRunId, pending.pasted);
      }
      throw error;
    } finally {
      if (isCurrent(pending.id, pending.revision)) { submitting = false; enableReview(); }
    }
  }
  $('analysis-start').onclick = guarded(() => beginReview());
  $('analysis-settings').onclick = () => { if (!sendNativeCommand('settings', 'analysis')) status('Open the installed MinuteShelf app and choose Settings → Analysis to configure providers and credentials.'); };
  $('analysis-review-cancel').onclick = () => { if (submitting) return; review = null; $('analysis-review').close(); };
  $('analysis-review').oncancel = event => { if (submitting) event.preventDefault(); else review = null; };
  window.meetingAnalysis = {
    setAvailable(value) { available = value; },
    open(id) { meetingId = id; generation++; state = null; resultSignature = ''; runSelection = null; review = null; submitting = false;
      $('analysis-review').close(); enableReview(); $('analysis-result').hidden = true; $('analysis-jobs').replaceChildren(); $('analysis-transcript').value = ''; renderTranscriptLimit(); poll(); }
  };
  setInterval(poll, 2000);
})();
