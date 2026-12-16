// The meeting context pack: a glossary for the transcriber and a brief with
// sources for the operator and the summary. One parser serves agent proposals
// and operator edits alike; everything after parseContent() trusts its value.
// <data>/meetings/<id>/context/pack.json and <data>/upcoming/<id>/pack.json:
// { schemaVersion: 1, glossary: [{ term, aliases, kind, weight }], brief,
//   sources: [{ title, url, retrievedAt }], origin: { by, agent, proposalId, upcomingId }, updatedAt,
//   briefOrigin: { by, agent, updatedAt } | null }
// origin is who last changed the pack; briefOrigin is who wrote the brief and when (absent in older packs).
const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./archive-store');

const SCHEMA = 1;
const KINDS = ['person', 'organization', 'acronym', 'term'];
const LIMITS = Object.freeze({ term: 48, aliases: 8, glossary: 200, brief: 60000, sources: 50, title: 300, url: 2048 });
// Line breaks, other control characters and the Unicode line separators.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
const object = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const fail = (message, statusCode = 400, reasons = [message]) => Object.assign(new Error(message), { statusCode, reasons });

function oneLine(value, max, label, reasons) {
  if (typeof value !== 'string') { reasons.push(`${label} must be text.`); return null; }
  const text = value.normalize('NFC').trim();
  if (!text) { reasons.push(`${label} is empty.`); return null; }
  if (CONTROL.test(text)) { reasons.push(`${label} must be one line without control characters.`); return null; }
  if ([...text].length > max) { reasons.push(`${label} is longer than ${max} characters.`); return null; }
  return text;
}

// Returns { value } or { reasons }. Missing aliases, kind and weight take the
// defaults [], "term" and 3, so the operator can type bare terms.
function parseContent(input) {
  const reasons = [];
  if (!object(input)) return { reasons: ['The context pack must be an object.'] };
  const glossary = [], seen = new Set();
  const entries = input.glossary === undefined ? [] : input.glossary;
  if (!Array.isArray(entries)) reasons.push('glossary must be a list.');
  else if (entries.length > LIMITS.glossary) reasons.push(`glossary has more than ${LIMITS.glossary} entries.`);
  else entries.forEach((entry, index) => {
    const label = `glossary[${index}]`;
    if (!object(entry)) return reasons.push(`${label} must be an object with a term.`);
    const term = oneLine(entry.term, LIMITS.term, `${label}.term`, reasons);
    const aliases = [];
    if (entry.aliases !== undefined && !Array.isArray(entry.aliases)) reasons.push(`${label}.aliases must be a list.`);
    else if ((entry.aliases || []).length > LIMITS.aliases) reasons.push(`${label}.aliases has more than ${LIMITS.aliases} entries.`);
    else for (const [i, alias] of (entry.aliases || []).entries()) { const text = oneLine(alias, LIMITS.term, `${label}.aliases[${i}]`, reasons); if (text) aliases.push(text); }
    const kind = entry.kind === undefined ? 'term' : entry.kind;
    if (!KINDS.includes(kind)) reasons.push(`${label}.kind must be one of ${KINDS.join(', ')}.`);
    const weight = entry.weight === undefined ? 3 : entry.weight;
    if (!Number.isInteger(weight) || weight < 1 || weight > 5) reasons.push(`${label}.weight must be a whole number from 1 to 5.`);
    for (const key of Object.keys(entry)) if (!['term', 'aliases', 'kind', 'weight'].includes(key)) reasons.push(`${label} has an unknown field: ${key}.`);
    if (term === null) return;
    const folded = term.toLowerCase();
    if (seen.has(folded)) return reasons.push(`The glossary has the term "${term}" twice.`);
    seen.add(folded);
    glossary.push({ term, aliases: [...new Set(aliases)], kind, weight });
  });
  // Every limit applies to the value as stored (normalized, encoded), so a pack
  // this parser accepts always parses again when it is read back.
  let brief = '';
  if (input.brief !== undefined && input.brief !== null) {
    if (typeof input.brief !== 'string') reasons.push('brief must be text.');
    else if (input.brief.includes('\0')) reasons.push('brief contains a NUL character.');
    else if (input.brief.length > 4 * LIMITS.brief) reasons.push(`brief is longer than ${LIMITS.brief} characters.`);
    else {
      const text = input.brief.normalize('NFC').trim();
      if (text.length > LIMITS.brief) reasons.push(`brief is longer than ${LIMITS.brief} characters.`); else brief = text;
    }
  }
  const sources = [];
  const list = input.sources === undefined ? [] : input.sources;
  if (!Array.isArray(list)) reasons.push('sources must be a list.');
  else if (list.length > LIMITS.sources) reasons.push(`sources has more than ${LIMITS.sources} entries.`);
  else list.forEach((source, index) => {
    const label = `sources[${index}]`;
    if (!object(source)) return reasons.push(`${label} must be an object with a title.`);
    const title = oneLine(source.title, LIMITS.title, `${label}.title`, reasons);
    let url = null, retrievedAt = null;
    if (source.url !== undefined && source.url !== null) {
      let parsed;
      try { parsed = typeof source.url === 'string' && source.url.length <= 4 * LIMITS.url && !CONTROL.test(source.url) ? new URL(source.url) : null; } catch {}
      if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.href.length > LIMITS.url) reasons.push(`${label}.url must be an http or https address of at most ${LIMITS.url} characters.`);
      else url = parsed.href;
    }
    if (source.retrievedAt !== undefined && source.retrievedAt !== null) {
      if (typeof source.retrievedAt !== 'string' || source.retrievedAt.length > 40 || !Number.isFinite(Date.parse(source.retrievedAt))) reasons.push(`${label}.retrievedAt must be an ISO 8601 time.`);
      else retrievedAt = new Date(source.retrievedAt).toISOString();
    }
    for (const key of Object.keys(source)) if (!['title', 'url', 'retrievedAt'].includes(key)) reasons.push(`${label} has an unknown field: ${key}.`);
    if (title !== null) sources.push({ title, url, retrievedAt });
  });
  if (!reasons.length && !glossary.length && !brief) reasons.push('The context pack has neither glossary terms nor a brief.');
  return reasons.length ? { reasons } : { value: { glossary, brief, sources } };
}

const ORIGIN_AGENTS = ['claude-code', 'codex'];
function origin({ by, agent = null, proposalId = null, upcomingId = null }) {
  return { by, agent: ORIGIN_AGENTS.includes(agent) ? agent : null, proposalId, upcomingId };
}
// briefOrigin: the brief's author, kept from the pack being replaced; by default the pack's own author when it has a brief.
function makePack(content, packOrigin, now = new Date(), briefOrigin) {
  const made = origin(packOrigin);
  return { schemaVersion: SCHEMA, ...content, origin: made, updatedAt: now.toISOString(),
    briefOrigin: !content.brief ? null : briefOrigin || { by: made.by, agent: made.agent, updatedAt: now.toISOString() } };
}
// Who wrote a pack's brief: its briefOrigin, or for a pack from before briefOrigin, the pack's own origin and time.
function briefAuthor(pack) {
  if (!pack?.brief) return null;
  return pack.briefOrigin || { by: pack.origin.by, agent: pack.origin.agent, updatedAt: pack.updatedAt };
}

// Terms for the transcriber only: no aliases, kinds, brief or sentences.
// Highest weight first; ties keep list order (Array.prototype.sort is stable).
function transcriberTerms(pack) {
  return [...(pack?.glossary || [])].sort((a, b) => b.weight - a.weight).map(entry => entry.term);
}

// A real directory that is not a symbolic link, or an error.
function realDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw fail('The context folder is not a regular local folder.', 409);
  return directory;
}
// Reads a pack file. Missing: null. Damaged or a non-file: an error with a reason.
function readPack(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; }
  if (!stat.isFile()) throw fail('The context pack is not a regular file.', 409);
  if (stat.size > 4 * 1024 * 1024) throw fail('The context pack file is larger than any valid pack. Delete it and add the context again.', 422);
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw fail('The context pack file is damaged. Delete it and add the context again.', 422); }
  if (!object(value) || value.schemaVersion !== SCHEMA || !object(value.origin)) throw fail('The context pack file has an unknown format.', 422);
  const parsed = parseContent(value);
  if (parsed.reasons) throw fail(`The context pack file is invalid: ${parsed.reasons[0]}`, 422, parsed.reasons);
  return { schemaVersion: SCHEMA, ...parsed.value,
    origin: origin({ by: value.origin.by === 'operator' ? 'operator' : 'agent', agent: value.origin.agent,
      proposalId: typeof value.origin.proposalId === 'string' ? value.origin.proposalId : null,
      upcomingId: typeof value.origin.upcomingId === 'string' ? value.origin.upcomingId : null }),
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    briefOrigin: object(value.briefOrigin) && parsed.value.brief ? { by: value.briefOrigin.by === 'operator' ? 'operator' : 'agent',
      agent: ORIGIN_AGENTS.includes(value.briefOrigin.agent) ? value.briefOrigin.agent : null,
      updatedAt: typeof value.briefOrigin.updatedAt === 'string' && value.briefOrigin.updatedAt.length <= 40 ? value.briefOrigin.updatedAt : null } : null };
}
// owner: the meeting folder (<data>/meetings/<id>, nested in context/) or the
// upcoming folder (<data>/upcoming/<id>). The pack's path, once every folder
// below the data folder on the way to it is a real folder and not a symbolic
// link: a link could make one meeting read, use or delete another's pack.
// A missing folder is not an error; the pack is then missing too.
function packFile(owner, nested) {
  for (const directory of [path.dirname(owner), owner, ...(nested ? [path.join(owner, 'context')] : [])]) {
    try { realDirectory(directory); } catch (error) { if (error.code === 'ENOENT') break; throw error; }
  }
  return nested ? path.join(owner, 'context', 'pack.json') : path.join(owner, 'pack.json');
}
function writePack(owner, pack, { nested = true } = {}) {
  realDirectory(owner);
  const file = packFile(owner, nested);
  if (nested) {
    const context = path.join(owner, 'context');
    fs.mkdirSync(context, { recursive: true, mode: 0o700 });
    realDirectory(context);
  }
  atomicWrite(file, JSON.stringify(pack, null, 2) + '\n');
  return pack;
}
function deletePack(owner, { nested = true } = {}) {
  realDirectory(owner);
  const file = packFile(owner, nested);
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  if (!stat.isFile()) throw fail('The context pack is not a regular file.', 409);
  fs.unlinkSync(file);
  return true;
}

module.exports = { SCHEMA, KINDS, LIMITS, CONTROL, parseContent, makePack, briefAuthor, transcriberTerms, readPack, writePack, deletePack, packFile, realDirectory, fail };
