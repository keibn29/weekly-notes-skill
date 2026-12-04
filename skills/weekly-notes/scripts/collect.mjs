#!/usr/bin/env node
// Collects the past week's activity (Claude Code sessions, git commits,
// weekly-report server context) into one compact markdown digest.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFileSync, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Truncation tiers [user, assistant]; the first tier is the spec default and
// later tiers are used only when the digest would exceed BUDGET_BYTES.
const CAP_TIERS = [[1200, 1500], [800, 800], [500, 500], [400, 300], [300, 200], [200, 120]];
const BUDGET_BYTES = 150 * 1024;
const CUT = '…[cut]';

// ---------- redaction ----------
const SECRET_PATTERNS = [
  /sk-[A-Za-z0-9_-]{20,}/g,
  /gh[pos]_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[bp]-[A-Za-z0-9-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/g,
  /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
  /(password|passwd|secret|api[_-]?key|token)\s*[:=]\s*\S+/gi,
];

export function redact(text) {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]');
  return out;
}

const normalize = (text) => redact(text).replace(/\s+/g, ' ').trim();
const cut = (s, max) => (s.length > max ? s.slice(0, max) + CUT : s);
const clip = (text, max) => cut(normalize(text), max);

// ---------- dates ----------
const pad = (n) => String(n).padStart(2, '0');

function isoWeekOf(d) {
  const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dow = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dow);
  const year = t.getUTCFullYear();
  const week = Math.ceil(((t - Date.UTC(year, 0, 1)) / 86400000 + 1) / 7);
  return { year, week };
}

const weekLabel = ({ year, week }) => `${year}-W${pad(week)}`;

function mondayOfIsoWeek(year, week) {
  const jan4 = new Date(year, 0, 4);
  const dow = jan4.getDay() || 7;
  return new Date(year, 0, 4 - (dow - 1) + (week - 1) * 7);
}

function weekRange(year, week) {
  const start = mondayOfIsoWeek(year, week);
  const end = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 6, 23, 59, 59, 999);
  return { start, end };
}

function defaultReportWeek(now) {
  const dow = now.getDay(); // 1=Mon, 2=Tue
  const ref = dow === 1 || dow === 2 ? new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7) : now;
  return isoWeekOf(ref);
}

function parseDay(s, endOfDay) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!m) throw new Error(`Invalid date "${s}", expected YYYY-MM-DD`);
  return endOfDay
    ? new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59, 999)
    : new Date(+m[1], +m[2] - 1, +m[3], 0, 0, 0, 0);
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`Unexpected argument "${a}"`);
    const key = a.slice(2);
    if (key === 'no-config-exclude' || key === 'notes-only' || key === 'no-slack') { o[key] = true; continue; }
    const val = argv[++i];
    if (val === undefined) throw new Error(`Missing value for ${a}`);
    if (key === 'exclude') (o.exclude ||= []).push(val);
    else o[key] = val;
  }
  return o;
}

function resolveRange(opts, now) {
  if (opts.week) {
    const m = /^(\d{4})-W(\d{2})$/.exec(opts.week);
    if (!m) throw new Error(`Invalid --week "${opts.week}", expected e.g. 2026-W48`);
    const year = +m[1], week = +m[2];
    return { ...weekRange(year, week), label: weekLabel({ year, week }) };
  }
  if (opts.since || opts.until) {
    const start = parseDay(opts.since || opts.until, false);
    const end = opts.until ? parseDay(opts.until, true) : now;
    return { start, end, label: weekLabel(isoWeekOf(end)) };
  }
  const n = Number(opts.days ?? 7); // default: rolling last 7 days
  if (!(n > 0)) throw new Error(`Invalid --days "${opts.days}"`);
  return { start: new Date(now.getTime() - n * 86400000), end: now, label: weekLabel(defaultReportWeek(now)) };
}

const fmtTs = (d) => `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const fmtDay = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const expandHome = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

// ---------- Claude Code sessions ----------
const WRAPPER_RE = /<(command-name|command-message|command-args|local-command-stdout|local-command-stderr|local-command-caveat)>/;

function extractUserText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function userPromptFromText(raw) {
  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (!text) return null;
  if (WRAPPER_RE.test(text)) {
    const name = /<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(text)?.[1];
    if (!name) return null;
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
    return args ? `${name} ${args}` : name;
  }
  if (text.startsWith('[Request interrupted')) return null;
  return text;
}

function lastAssistantText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const texts = content.filter((b) => b && b.type === 'text' && typeof b.text === 'string' && b.text.trim());
  return texts.length ? texts[texts.length - 1].text.trim() : '';
}

function decodeDirName(name) {
  return name.replace(/^-/, '/').replace(/-/g, '/');
}

async function scanFile(file, dirName, range, sessions, seenUuids) {
  const rl = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  let current = null; // current turn of this file
  const fileKey = path.basename(file, '.jsonl');
  const get = (e) => {
    const id = e.sessionId || fileKey;
    if (!sessions.has(id)) {
      sessions.set(id, { id, dirName, cwd: null, branch: null, title: null, first: null, turns: [] });
    }
    return sessions.get(id);
  };

  for await (const line of rl) {
    if (!line) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!e || typeof e !== 'object') continue;

    if (e.type === 'summary' && e.summary) { get(e).title ||= e.summary; continue; }
    if (e.type === 'ai-title' && e.aiTitle) { get(e).title ||= e.aiTitle; continue; }
    if (e.type !== 'user' && e.type !== 'assistant') continue;
    if (e.isSidechain || !e.timestamp) continue;
    const ts = new Date(e.timestamp);
    if (isNaN(ts) || ts < range.start || ts > range.end) continue;

    const s = get(e);
    if (e.cwd && !s.cwd) s.cwd = e.cwd;
    if (e.gitBranch && !s.branch) s.branch = e.gitBranch;
    if (!s.first || ts < s.first) s.first = ts;

    if (e.type === 'user') {
      if (e.isMeta) continue;
      const prompt = userPromptFromText(extractUserText(e.message?.content));
      if (!prompt) continue;
      if (e.uuid) {
        if (seenUuids.has(e.uuid)) { current = null; continue; }
        seenUuids.add(e.uuid);
      }
      current = { ts, user: normalize(prompt), final: '' };
      s.turns.push(current);
    } else if (current) {
      const t = lastAssistantText(e.message?.content);
      if (t) current.final = normalize(t);
    }
  }
}

async function collectSessions(range) {
  const root = path.join(os.homedir(), '.claude', 'projects');
  const sessions = new Map();
  const seenUuids = new Set();
  let dirs = [];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()); } catch { /* none */ }
  for (const d of dirs) {
    if (d.name.startsWith('-private-tmp-') || d.name.includes('-Library-Application-Support-')) continue;
    const dir = path.join(root, d.name);
    let files = [];
    try { files = fs.readdirSync(dir, { withFileTypes: true }).filter((f) => f.isFile() && f.name.endsWith('.jsonl')); } catch { continue; }
    for (const f of files) {
      const full = path.join(dir, f.name);
      try { if (fs.statSync(full).mtime < range.start) continue; } catch { continue; }
      try { await scanFile(full, d.name, range, sessions, seenUuids); } catch (err) {
        process.stderr.write(`warn: failed reading ${full}: ${err.message}\n`);
      }
    }
  }
  const list = [...sessions.values()].filter((s) => s.turns.length);
  for (const s of list) s.turns.sort((a, b) => a.ts - b.ts);
  return list;
}

function renderSessions(list, userMax, assistantMax) {
  const byProject = new Map();
  for (const s of list) {
    const key = s.cwd || decodeDirName(s.dirName);
    if (!byProject.has(key)) byProject.set(key, []);
    byProject.get(key).push(s);
  }
  const out = ['## Claude Code sessions', ''];
  if (!byProject.size) out.push('_No sessions in range._', '');
  for (const [proj, sess] of [...byProject].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.push(`### ${proj.replace(os.homedir(), '~')}`, '');
    for (const s of sess.sort((a, b) => a.first - b.first)) {
      const meta = [fmtTs(s.first), s.branch ? `branch ${s.branch}` : null, `${s.turns.length} turns`].filter(Boolean).join(', ');
      out.push(`#### ${s.title ? clip(s.title, 150) : '(untitled)'} (${meta})`);
      for (const t of s.turns) {
        out.push(`- [${fmtTs(t.ts)}] USER: ${cut(t.user, userMax)}`);
        if (t.final) out.push(`  → CLAUDE: ${cut(t.final, assistantMax)}`);
      }
      out.push('');
    }
  }
  return out.join('\n');
}

// ---------- exclusion ----------
function loadConfig() {
  const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  const file = path.join(base, 'weekly-notes.json');
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return {}; }
  try {
    return JSON.parse(raw) ?? {};
  } catch (err) {
    process.stderr.write(`warn: invalid JSON in ${file} (${err.message}); ignoring config\n`);
    return {};
  }
}

function loadConfigExcludes(cfg) {
  const list = cfg?.exclude;
  return Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
}

function buildExcluder(patterns) {
  const home = os.homedir();
  const rules = patterns.map((raw) => {
    const p = raw.trim().toLowerCase();
    if (p === '~' || p === 'home' || p === home.toLowerCase()) return { home: true };
    const re = new RegExp('^' + p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    return { re, full: p.includes('/') };
  });
  return (dir) => {
    if (!dir || !rules.length) return false;
    const base = path.basename(dir).toLowerCase();
    return rules.some((r) => (r.home ? dir === home : r.re.test(r.full ? dir.toLowerCase() : base)));
  };
}

// ---------- git ----------
function git(args, cwd, timeout = 20000) {
  return execFileSync('git', args, { cwd, timeout, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 });
}

function repoInfo(dir) {
  try {
    const [top, common] = git(['rev-parse', '--show-toplevel', '--git-common-dir'], dir).trim().split('\n');
    return { top, key: fs.realpathSync(path.resolve(dir, common)) };
  } catch { return null; }
}

function candidateDirs(sessionCwds, projectsRoot) {
  const dirs = new Set();
  for (const c of sessionCwds) if (c && fs.existsSync(c)) dirs.add(c);
  try {
    for (const d of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
      const p = path.join(projectsRoot, d.name);
      if (d.isDirectory() && fs.existsSync(path.join(p, '.git'))) dirs.add(p);
    }
  } catch { /* projects root missing */ }
  return dirs;
}

function parseGitLog(raw) {
  const commits = [];
  let last = null;
  for (const line of raw.split('\n')) {
    if (/^[0-9a-f]{7,}\|/.test(line)) {
      const [hash, date, refs, ...rest] = line.split('|');
      last = { hash, date, refs, subject: rest.join('|'), stat: '' };
      commits.push(last);
    } else if (last && /changed/.test(line)) {
      last.stat = line.trim().replace(/ files? changed/, ' files').replace(/ insertions?\(\+\)/, '+').replace(/, (\d+) deletions?\(-\)/, ' -$1').replace(/,? ?(\d+)\+/, ' +$1');
    }
  }
  return commits;
}

function collectGit(range, email, sessionCwds, projectsRoot, isExcluded, excluded) {
  const repos = new Map();
  for (const dir of candidateDirs(sessionCwds, projectsRoot)) {
    const info = repoInfo(dir);
    if (!info || repos.has(info.key)) continue;
    if (isExcluded(info.top) || isExcluded(dir)) { excluded.add(info.top); continue; }
    repos.set(info.key, info.top);
  }
  const results = [];
  for (const top of repos.values()) {
    try {
      const raw = git(['log', '--exclude=refs/stash', '--all', '--no-merges', `--since=${range.start.toISOString()}`, `--until=${range.end.toISOString()}`,
        `--author=${email}`, '--pretty=format:%h|%ad|%D|%s', '--date=short', '--shortstat'], top);
      const commits = parseGitLog(raw);
      if (!commits.length) continue;
      const branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], top).trim();
      const dirty = git(['status', '--porcelain'], top).split('\n').filter(Boolean).length;
      results.push({ top, commits, branch, dirty });
    } catch (err) {
      process.stderr.write(`warn: git failed in ${top}: ${err.message.split('\n')[0]}\n`);
    }
  }
  return results.sort((a, b) => a.top.localeCompare(b.top));
}

function renderGit(results) {
  const out = ['## Git activity', ''];
  if (!results.length) out.push('_No commits by this author in range._', '');
  for (const r of results) {
    out.push(`### ${r.top.replace(os.homedir(), '~')} (current branch ${r.branch}, ${r.dirty} uncommitted files)`);
    for (const c of r.commits) {
      const refs = c.refs ? ` {${redact(c.refs)}}` : '';
      out.push(`- ${c.hash} ${c.date}${refs} ${clip(c.subject, 200)}${c.stat ? ` [${c.stat}]` : ''}`);
    }
    out.push('');
  }
  return out.join('\n');
}

// ---------- weekly-report server context ----------
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => obj && obj[k] !== undefined).map((k) => [k, obj[k]]));
const nonEmpty = (v) => (Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined && v !== '');

function collectContext(label) {
  const r = spawnSync('wr', ['context', label], { encoding: 'utf8', timeout: 15000 });
  if (r.error) {
    const why = r.error.code === 'ENOENT' ? '`wr` not found on PATH' : r.error.message;
    return { error: why.split('\n')[0] };
  }
  if (r.status !== 0) {
    const msg = (r.stderr || r.stdout || `exit code ${r.status}`).trim().split('\n')[0];
    return { error: msg };
  }
  try {
    let j = JSON.parse(r.stdout);
    if (j && j.data && !j.open_items) j = j.data;
    return { data: j };
  } catch {
    return { error: `unparsable output: ${(r.stdout || '').trim().split('\n')[0].slice(0, 200)}` };
  }
}

function renderContext(label, ctx) {
  const out = [`## Weekly-report context`, ''];
  if (ctx.error) {
    out.push(`UNAVAILABLE: ${redact(ctx.error)}`, '(Possible cause: outside the company LAN, or not logged in via \`wr login\`.)', '');
    return out.join('\n');
  }
  const j = ctx.data || {};
  const slim = {
    week: label,
    deadline: j.deadline,
    commitment_due_range: j.commitment_due_range,
    open_items: (j.open_items || []).map((i) => pick(i, ['item_id', 'title', 'kind', 'status', 'hill', 'goal_id', 'needs_appetite_decision', 'last_next_step', 'last_eta'])),
    commitments_to_review: (j.commitments_to_review || []).map((c) => pick(c, ['commitment_id', 'what', 'due', 'item_ref'])),
    open_requests_with_answers: (j.open_requests || []).filter((q) => nonEmpty(q.answers) || nonEmpty(q.answer) || nonEmpty(q.reply)),
  };
  out.push('```json', redact(JSON.stringify(slim)), '```', '');
  return out.join('\n');
}

// Note for ranges that start before the report week's Monday (rolling window).
function overlapNote(range) {
  const [, y, w] = /^(\d{4})-W(\d{2})$/.exec(range.label);
  const weekStart = mondayOfIsoWeek(+y, +w);
  const startDay = new Date(range.start.getFullYear(), range.start.getMonth(), range.start.getDate());
  const days = Math.round((weekStart - startDay) / 86400000);
  return days > 0 ? [`Note: range includes ${days} day(s) before ${range.label} start (${fmtDay(weekStart)})`] : [];
}

// ---------- main ----------
async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const now = new Date();
  const range = resolveRange(opts, now);
  const email = opts.email || (() => { try { return git(['config', '--global', 'user.email'], process.cwd()).trim(); } catch { return ''; } })();
  const projectsRoot = expandHome(opts['projects-root'] || '~/Projects');
  const outFile = expandHome(opts.out || `/tmp/weekly-notes-raw-${range.label}.md`);

  const config = loadConfig();
  const patterns = [
    ...(opts['no-config-exclude'] ? [] : loadConfigExcludes(config)),
    ...(opts.exclude || []).flatMap((v) => v.split(',')),
  ].map((x) => x.trim()).filter(Boolean);
  const isExcluded = buildExcluder(patterns);
  const excluded = new Set();

  const allSessions = await collectSessions(range);
  const topCache = new Map();
  const topOf = (cwd) => {
    if (!topCache.has(cwd)) topCache.set(cwd, fs.existsSync(cwd) ? repoInfo(cwd)?.top : undefined);
    return topCache.get(cwd);
  };
  const sessions = allSessions.filter((s) => {
    const cwd = s.cwd || decodeDirName(s.dirName);
    if (isExcluded(cwd) || (s.cwd && isExcluded(topOf(s.cwd)))) { excluded.add(cwd); return false; }
    return true;
  });
  const cwds = new Set(sessions.map((s) => s.cwd).filter(Boolean));
  const gitResults = email ? collectGit(range, email, cwds, projectsRoot, isExcluded, excluded) : [];
  const shown = [...excluded].map((x) => x.replace(os.homedir(), '~')).sort();
  const ctx = collectContext(range.label);

  const header = [
    `# Weekly raw digest ${range.label}`,
    `Range: ${fmtDay(range.start)} ${pad(range.start.getHours())}:${pad(range.start.getMinutes())} -> ${fmtDay(range.end)} ${pad(range.end.getHours())}:${pad(range.end.getMinutes())} (local time)`,
    `Email: ${email || '(unknown)'}`,
    ...overlapNote(range),
    `Excluded: patterns [${patterns.join(', ') || 'none'}]; projects excluded: ${shown.join(', ') || 'none'}`,
    // Slack is collected by the skill (Slack MCP), not by this script; this line hands it the exact range.
    opts['no-slack']
      ? 'Slack: disabled (--no-slack)'
      : config.slack_server === 'off'
      ? 'Slack: disabled (slack_server: off)'
      : `Slack: after=${Math.floor(range.start.getTime() / 1000)} before=${Math.floor(range.end.getTime() / 1000)} (unix seconds) days=${fmtDay(range.start)}..${fmtDay(range.end)}`,
    '',
  ].join('\n');

  const fixed = [header, renderContext(range.label, ctx), renderGit(gitResults)].join('\n');
  let md = '';
  let tier = 0;
  for (; tier < CAP_TIERS.length; tier++) {
    md = [fixed, renderSessions(sessions, ...CAP_TIERS[tier])].join('\n');
    if (Buffer.byteLength(md) <= BUDGET_BYTES) break;
  }
  tier = Math.min(tier, CAP_TIERS.length - 1);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, md);

  const turns = sessions.reduce((n, s) => n + s.turns.length, 0);
  const commits = gitResults.reduce((n, r) => n + r.commits.length, 0);
  process.stderr.write(`${outFile}\nsessions=${sessions.length} turns=${turns} commits=${commits} excluded=${excluded.size} bytes=${Buffer.byteLength(md)} context=${ctx.error ? 'unavailable' : 'ok'} caps(user/assistant)=${CAP_TIERS[tier].join('/')}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => { process.stderr.write(`error: ${err.message}\n`); process.exit(1); });
}
