// AI 小说创作台 · 本地单用户服务（Node ≥ 22，零依赖）
// 职责：SQLite 持久化、静态页面、OpenAI 协议 /chat/completions 流式转发
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const DATA_DIR = path.join(ROOT, 'data');
const DB_PATH = process.env.NOVEL_DB || path.join(DATA_DIR, 'novel.db');
const PORT = Number(process.env.PORT) || 5173;
const HOST = '127.0.0.1';
const PROMPT_DIR = path.join(ROOT, 'prompts');

// ---------- 数据库 ----------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  idea TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  target_words INTEGER NOT NULL DEFAULT 0,
  settings_json TEXT NOT NULL DEFAULT '{}',   -- 设定集（唯一真相源）
  outline_json TEXT NOT NULL DEFAULT '{}',    -- 分卷大纲 + 章节细纲
  style_json TEXT NOT NULL DEFAULT '{}',      -- 文风档案
  state_json TEXT NOT NULL DEFAULT '{}',      -- 人物状态 / 伏笔 / 时间线
  status TEXT NOT NULL DEFAULT 'idea',        -- idea|setting|outline|chapter
  stage_locks_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS chapters (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  num INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  plan_json TEXT NOT NULL DEFAULT '{}',       -- 细纲：核心事件/冲突/钩子
  content TEXT NOT NULL DEFAULT '',
  words INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'planned',     -- planned|draft|confirmed
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(project_id, num)
);
CREATE INDEX IF NOT EXISTS idx_chapters_project ON chapters(project_id, num);
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);

const parse = (s, fallback) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
const now = () => new Date().toISOString();

function getSettings() {
  const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get('llm');
  return parse(row && row.value, {});
}
function saveSettings(obj) {
  db.prepare('INSERT INTO app_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run('llm', JSON.stringify(obj));
}

function emptyState() {
  return { characters: [], foreshadows: [], timeline: [] };
}

function loadProject(id) {
  const p = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!p) return null;
  return {
    id: p.id, title: p.title, idea: p.idea, genre: p.genre, target_words: p.target_words,
    settings: parse(p.settings_json, {}), outline: parse(p.outline_json, {}),
    style: parse(p.style_json, {}), state: parse(p.state_json, emptyState()), status: p.status,
    stageLocks: parse(p.stage_locks_json, {}),
    created_at: p.created_at, updated_at: p.updated_at,
    chapters: db.prepare('SELECT * FROM chapters WHERE project_id = ? ORDER BY num').all(id).map(c => ({
      id: c.id, num: c.num, title: c.title, plan: parse(c.plan_json, {}), content: c.content,
      words: c.words, status: c.status, updated_at: c.updated_at,
    })),
  };
}

function updateProject(id, fields) {
  const cur = db.prepare('SELECT * FROM projects WHERE id = ?').get(id);
  if (!cur) return null;
  const map = {
    title: 'title', idea: 'idea', genre: 'genre', status: 'status',
    settings: ['settings_json', v => JSON.stringify(v || {})],
    outline: ['outline_json', v => JSON.stringify(v || {})],
    style: ['style_json', v => JSON.stringify(v || {})],
    state: ['state_json', v => JSON.stringify(v || emptyState())],
    stageLocks: ['stage_locks_json', v => JSON.stringify(v || {})],
    target_words: 'target_words',
  };
  const sets = [], vals = [];
  for (const [k, v] of Object.entries(fields)) {
    const m = map[k]; if (!m) continue;
    const [col, fn] = Array.isArray(m) ? m : [m, x => x];
    sets.push(`${col} = ?`); vals.push(fn(v));
  }
  if (!sets.length) return loadProject(id);
  sets.push('updated_at = ?'); vals.push(now(), id);
  db.prepare(`UPDATE projects SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  return loadProject(id);
}

function formatValue(v, indent = '') {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'string') return v;
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) {
    return v.map(item => {
      if (item && typeof item === 'object') {
        const lines = Object.entries(item).filter(([, val]) => val !== '' && val !== null && val !== undefined)
          .map(([k, val]) => `${indent}- ${k}：${formatValue(val, indent + '  ')}`);
        return lines.join('\n');
      }
      return `${indent}- ${item}`;
    }).filter(Boolean).join('\n');
  }
  return Object.entries(v).filter(([, val]) => val !== '' && val !== null && val !== undefined && !(Array.isArray(val) && !val.length) && !(typeof val === 'object' && !Array.isArray(val) && !Object.keys(val).length))
    .map(([k, val]) => {
      const text = formatValue(val, indent + '  ');
      return text.includes('\n') ? `${indent}【${k}】\n${text}` : `${indent}${k}：${text}`;
    }).join('\n\n');
}
function buildExportAll(project) {
  const parts = [project.title];
  if (project.genre) parts.push(`题材：${project.genre}`);
  if (project.idea) parts.push(`【创意 / 梗概】\n${project.idea}`);
  const settings = formatValue(project.settings);
  if (settings) parts.push(`【设定集】\n\n${settings}`);
  const style = formatValue(project.style);
  if (style) parts.push(`【文风档案】\n\n${style}`);
  const outlineParts = [];
  const volumes = project.outline && Array.isArray(project.outline.volumes) ? project.outline.volumes : [];
  if (volumes.length) outlineParts.push(`【分卷大纲】\n${formatValue(volumes)}`);
  const planLines = project.chapters.map(c => {
    const plan = c.plan || {};
    const bits = [`第${c.num}章 ${c.title || ''}`.trim()];
    if (plan.core || plan.event) bits.push(`核心事件：${plan.core || plan.event}`);
    if (plan.conflict) bits.push(`冲突：${plan.conflict}`);
    if (plan.hook) bits.push(`钩子：${plan.hook}`);
    return bits.join('\n');
  });
  if (planLines.length) outlineParts.push(`【章节细纲】\n\n${planLines.join('\n\n')}`);
  if (outlineParts.length) parts.push(`【大纲】\n\n${outlineParts.join('\n\n')}`);
  const state = formatValue(project.state);
  if (state) parts.push(`【人物状态 / 伏笔 / 时间线】\n\n${state}`);
  const written = project.chapters.filter(c => (c.content || '').trim());
  if (written.length) {
    parts.push('【正文】');
    for (const c of written) parts.push(`第${c.num}章 ${c.title || ''}\n\n${c.content.trim()}`);
  }
  return parts.join('\n\n\n') + '\n';
}
function countWords(s) { return (s || '').replace(/\s/g, '').length; }

function upsertChapter(projectId, num, data) {
  const existing = db.prepare('SELECT * FROM chapters WHERE project_id = ? AND num = ?').get(projectId, num);
  const content = data.content ?? (existing ? existing.content : '');
  const plan = data.plan ?? (existing ? parse(existing.plan_json, {}) : {});
  const title = data.title ?? (existing ? existing.title : '');
  const status = data.status ?? (existing ? existing.status : 'planned');
  if (existing) {
    db.prepare('UPDATE chapters SET title=?, plan_json=?, content=?, words=?, status=?, updated_at=? WHERE id=?')
      .run(title, JSON.stringify(plan || {}), content, countWords(content), status, now(), existing.id);
  } else {
    db.prepare('INSERT INTO chapters(project_id, num, title, plan_json, content, words, status, updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(projectId, num, title, JSON.stringify(plan || {}), content, countWords(content), status, now());
  }
  return db.prepare('SELECT * FROM chapters WHERE project_id = ? AND num = ?').get(projectId, num);
}

// ---------- 提示词 ----------
function loadPrompt(name) {
  const file = path.join(PROMPT_DIR, name + '.md');
  if (!fs.existsSync(file)) throw new Error(`提示词模板缺失: prompts/${name}.md`);
  return fs.readFileSync(file, 'utf8');
}
// 模板语法：{{var}} 直接替换；{{#each items}}...{{/each}} 列表循环（循环体内 {{.}} 或 {{field}}）
function renderPrompt(name, vars) {
  // 剥掉给维护者看的 HTML 注释，不发给模型
  let tpl = loadPrompt(name).replace(/<!--[\s\S]*?-->\n?/g, '').trim();
  tpl = tpl.replace(/{{#each (\w+)}}([\s\S]*?){{\/each}}/g, (_, key, body) => {
    const list = vars[key];
    if (!Array.isArray(list) || !list.length) return '';
    return list.map(item => body.replace(/{{\.}}/g, typeof item === 'string' ? item : JSON.stringify(item))
      .replace(/{{(\w+)}}/g, (m, f) => (item && typeof item === 'object' && f in item) ? String(item[f]) : m))
      .join('');
  });
  return tpl.replace(/{{(\w+)}}/g, (_, k) => (vars[k] === undefined || vars[k] === null) ? '' : String(vars[k]));
}

function settingSummary(project) {
  const s = project.settings || {};
  const lines = [];
  const push = (label, v) => { if (v) lines.push(`【${label}】\n${typeof v === 'string' ? v : JSON.stringify(v, null, 0)}`); };
  push('世界背景', s.world);
  push('地图与势力', s.factions);
  push('力量体系', s.powerSystem);
  if (Array.isArray(s.characters) && s.characters.length) {
    push('主要人物', s.characters.map(c => `- ${c.name || ''}（${c.role || ''}）：性格 ${c.personality || ''}；动机 ${c.motivation || ''}；关系 ${c.relations || ''}`).join('\n'));
  }
  push('主线冲突', s.mainConflict);
  push('爽点节奏', s.pacing);
  return lines.join('\n\n');
}
// ---------- OpenAI 协议调用 ----------
function resolveModel(kind) {
  const cfg = getSettings();
  const key = kind === 'chapter' ? 'chapterModel' : 'model';
  return cfg[key] || cfg.model || '';
}
async function chatStream({ kind, messages, onDelta, signal }) {
  const cfg = getSettings();
  if (!cfg.baseUrl || !cfg.model) throw new Error('尚未配置模型，请到「设置」填写接口地址、密钥和模型名');
  const model = resolveModel(kind);
  const url = cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions';
  let res;
  try {
    res = await fetch(url, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
      body: JSON.stringify({ model, messages, stream: true, temperature: cfg.temperature ?? 0.8 }),
    });
  } catch (e) {
    if (e.name === 'AbortError') throw e;
    throw new Error(`无法连接模型接口 ${url}，请检查设置中的 base_url 是否正确（${e.cause?.code || e.message}）`);
  }
  if (!res.ok) { const t = await res.text(); throw new Error(`模型接口 ${res.status}: ${t.slice(0, 300)}`); }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', full = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n'); buf = lines.pop();
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith('data:')) continue;
      const payload = t.slice(5).trim();
      if (payload === '[DONE]') continue;
      try {
        const j = JSON.parse(payload);
        const d = j.choices?.[0]?.delta?.content || '';
        if (d) { full += d; onDelta(d); }
      } catch { /* 忽略不完整片段 */ }
    }
  }
  return full;
}

function parseJsonLoose(text, fallbackString = false) {
  if (!text) throw new Error('模型未返回内容');
  const body = (text.match(/```(?:json)?\s*([\s\S]*?)```/) ? text.match(/```(?:json)?\s*([\s\S]*?)```/)[1] : text).trim();
  try { return JSON.parse(body); } catch { /* 继续 */ }
  const a = body.indexOf('{'), b = body.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(body.slice(a, b + 1)); } catch { /* 继续 */ } }
  const c = body.indexOf('['), d = body.lastIndexOf(']');
  if (c >= 0 && d > c) { try { return JSON.parse(body.slice(c, d + 1)); } catch { /* 继续 */ } }
  if (fallbackString) return body; // 允许模型对字符串型字段直接返回正文
  throw new Error('模型返回的不是有效 JSON，请重试或调整提示词');
}

// ---------- 各生成环节 ----------
const GEN = {
  async ideas(project) {
    const out = await chatStream({ kind: 'setting', messages: [
      { role: 'system', content: renderPrompt('ideas_system', {}) },
      { role: 'user', content: renderPrompt('ideas_user', { genre: project.genre, idea: project.idea }) },
    ], onDelta: () => {} });
    const list = parseJsonLoose(out);
    if (!Array.isArray(list)) throw new Error('ideas 应返回数组');
    return list.slice(0, 3).map(x => typeof x === 'string' ? { title: '', summary: x } : x);
  },
  async setting(project, signal) {
    const sys = renderPrompt('setting_system', { genre: project.genre });
    const usr = renderPrompt('setting_user', { idea: project.idea, genre: project.genre });
    return chatStream({ kind: 'setting', messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }], onDelta: s => sendSse('delta', { text: s }), signal });
  },
  async settingItem(project, key, signal) {
    const sys = renderPrompt('setting_system', { genre: project.genre });
    const usr = renderPrompt('setting_item_user', { key, current: JSON.stringify(project.settings[key] ?? null), setting: settingSummary(project), idea: project.idea });
    return chatStream({ kind: 'setting', messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }], onDelta: s => sendSse('delta', { text: s }), signal });
  },
  async outline(project, signal) {
    return chatStream({ kind: 'setting', messages: [
      { role: 'system', content: renderPrompt('outline_system', {}) },
      { role: 'user', content: renderPrompt('outline_user', { setting: settingSummary(project), volumes: 3, chapters: 30, target_words: project.target_words || 2500 }) },
    ], onDelta: s => sendSse('delta', { text: s }), signal });
  },
  async chapterPlan(project, num, signal) {
    const prev = project.chapters.find(c => c.num === num - 1);
    return chatStream({ kind: 'setting', messages: [
      { role: 'system', content: renderPrompt('chapter_plan_system', {}) },
      { role: 'user', content: renderPrompt('chapter_plan_user', {
        num, setting: settingSummary(project), outline: JSON.stringify(project.outline || {}),
        prevTitle: prev ? prev.title : '（无，本章是第一章）', prevEnding: prev ? (prev.content || '').slice(-600) : '',
        state: JSON.stringify(project.state || {}),
      }) },
    ], onDelta: s => sendSse('delta', { text: s }), signal });
  },
  async chapter(project, num, signal, mode = 'write') {
    const ch = project.chapters.find(c => c.num === num);
    if (!ch) throw new Error('章节不存在');
    const prev = project.chapters.find(c => c.num === num - 1);
    const style = project.style || {};
    const sys = renderPrompt('chapter_system', { genre: project.genre, style_features: style.features || '（无特殊要求，保持自然流畅）', style_authors: style.authors || '（无）' });
    if (mode === 'append' && (ch.content || '').trim()) {
      // 续写：以本章已有正文末尾为上文，不重复细纲已完成的部分
      const usr = renderPrompt('chapter_append_user', {
        num, title: ch.title, plan: JSON.stringify(ch.plan || {}, null, 2), setting: settingSummary(project),
        state: JSON.stringify(project.state || {}), existing: (ch.content || '').slice(-1200),
        remaining_words: Math.max(300, (project.target_words || 2500) - countWords(ch.content)),
      });
      return chatStream({ kind: 'chapter', messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }], onDelta: s => sendSse('delta', { text: s }), signal });
    }
    const usr = renderPrompt('chapter_user', {
      num, title: ch.title, plan: JSON.stringify(ch.plan || {}, null, 2),
      setting: settingSummary(project), state: JSON.stringify(project.state || {}),
      prevTitle: prev ? prev.title : '（无）', prevEnding: prev ? (prev.content || '').slice(-800) : '',
      target_words: project.target_words || 2500,
    });
    return chatStream({ kind: 'chapter', messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }], onDelta: s => sendSse('delta', { text: s }), signal });
  },
  async updateState(project, num, content, signal) {
    const out = await chatStream({ kind: 'setting', messages: [
      { role: 'system', content: renderPrompt('state_system', {}) },
      { role: 'user', content: renderPrompt('state_user', {
        num, title: project.chapters.find(c => c.num === num)?.title || '', content,
        state: JSON.stringify(project.state || {}),
      }) },
    ], onDelta: () => {}, signal });
    const st = parseJsonLoose(out);
    return { characters: st.characters || [], foreshadows: st.foreshadows || [], timeline: st.timeline || [] };
  },
  async styleFromAuthor(project, authors, signal) {
    const out = await chatStream({ kind: 'setting', messages: [
      { role: 'system', content: renderPrompt('style_system', {}) },
      { role: 'user', content: renderPrompt('style_user', { authors, samples: '（未提供样本，请基于你对该作者公开作品的了解分析）' }) },
    ], onDelta: () => {}, signal });
    return { authors, features: out.trim(), source: 'author' };
  },
  async styleFromSample(project, sample, signal) {
    const out = await chatStream({ kind: 'setting', messages: [
      { role: 'system', content: renderPrompt('style_system', {}) },
      { role: 'user', content: renderPrompt('style_user', { authors: '（样本章节）', samples: sample }) },
    ], onDelta: () => {}, signal });
    return { authors: '样本章节', features: out.trim(), source: 'sample' };
  },
};

// ---------- HTTP ----------
function sendSse(event, data) { sseClients.forEach(res => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); }
const sseClients = new Set();

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 20e6) { reject(new Error('请求体过大')); req.destroy(); } });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('请求体不是合法 JSON')); } });
    req.on('error', reject);
  });
}
const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(obj)); };

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  const p = url.pathname;
  try {
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n'); sseClients.add(res); req.on('close', () => sseClients.delete(res)); return;
    }
    if (p === '/api/settings' && req.method === 'GET') return json(res, 200, getSettings());
    if (p === '/api/settings' && req.method === 'POST') { saveSettings(await readBody(req)); return json(res, 200, { ok: true }); }
    if (p === '/api/test' && req.method === 'POST') {
      // 用一条极短的非流式请求验证接口地址、密钥与模型名
      const cfg = getSettings();
      if (!cfg.baseUrl || !cfg.model) return json(res, 200, { ok: false, error: '请先填写接口地址和模型名' });
      try {
        const r = await fetch(cfg.baseUrl.replace(/\/+$/, '') + '/chat/completions', {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}) },
          body: JSON.stringify({ model: cfg.model, messages: [{ role: 'user', content: '回复「OK」' }], max_tokens: 5 }),
        });
        if (!r.ok) return json(res, 200, { ok: false, error: `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}` });
        const j = await r.json(); return json(res, 200, { ok: true, model: j.model || cfg.model });
      } catch (e) { return json(res, 200, { ok: false, error: e.message }); }
    }

    if (p === '/api/projects' && req.method === 'GET') {
      const rows = db.prepare("SELECT id, title, genre, status, updated_at, (SELECT COUNT(*) FROM chapters WHERE project_id = projects.id AND status = 'confirmed') AS done, (SELECT COALESCE(SUM(words),0) FROM chapters WHERE project_id = projects.id) AS words FROM projects ORDER BY updated_at DESC").all();
      return json(res, 200, rows);
    }
    if (p === '/api/projects' && req.method === 'POST') {
      const b = await readBody(req);
      const r = db.prepare('INSERT INTO projects(title, idea, genre, target_words, state_json) VALUES(?,?,?,?,?)').run(b.title || '未命名作品', b.idea || '', b.genre || '', Number(b.target_words) || 2500, JSON.stringify(emptyState()));
      return json(res, 200, loadProject(Number(r.lastInsertRowid)));
    }
    // 路由：/api/projects/:id  或  /api/projects/:id/<action>  或  /api/projects/:id/gen/<kind>
    const mp = p.match(/^\/api\/projects\/(\d+)(?:\/([a-zA-Z_-]+(?:\/[a-zA-Z_]+)?))?$/);
    if (mp) {
      const id = Number(mp[1]), action = mp[2] || '';
      if (action === '' && req.method === 'GET') { const pr = loadProject(id); return pr ? json(res, 200, pr) : json(res, 404, { error: '不存在' }); }
      if (action === '' && req.method === 'PUT') { const pr = updateProject(id, await readBody(req)); return pr ? json(res, 200, pr) : json(res, 404, { error: '不存在' }); }
      if (action === '' && req.method === 'DELETE') { db.prepare('DELETE FROM chapters WHERE project_id = ?').run(id); db.prepare('DELETE FROM projects WHERE id = ?').run(id); return json(res, 200, { ok: true }); }
      if (action === 'chapters' && req.method === 'PUT') {
        const b = await readBody(req); if (!Number.isInteger(b.num)) return json(res, 400, { error: 'num 必须是整数' });
        upsertChapter(id, b.num, b); return json(res, 200, loadProject(id));
      }
      if (action.startsWith('gen/') && req.method === 'POST') {
        const kind = action.slice(4);
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        const b = await readBody(req);
        const ac = new AbortController(); req.on('close', () => { if (!res.writableEnded) ac.abort(); });
        if (kind === 'ideas') return json(res, 200, await GEN.ideas(project));
        if (kind === 'style') {
          const st = b.mode === 'sample' ? await GEN.styleFromSample(project, String(b.sample || ''), ac.signal) : await GEN.styleFromAuthor(project, String(b.authors || ''), ac.signal);
          return json(res, 200, updateProject(id, { style: st }));
        }
        if (kind === 'state') {
          const num = Number(b.num); const ch = project.chapters.find(c => c.num === num);
          if (!ch) return json(res, 400, { error: '章节不存在' });
          const st = await GEN.updateState(project, num, ch.content, ac.signal);
          return json(res, 200, updateProject(id, { state: st }));
        }
        // 流式生成：SSE 推送到页面，同时把结果落库
        const streamKinds = { setting: 'setting', 'setting_item': 'settingItem', outline: 'outline', chapter_plan: 'chapterPlan', chapter: 'chapter' };
        if (!streamKinds[kind]) return json(res, 400, { error: '未知生成类型' });
        if (kind === 'chapter_plan' || kind === 'chapter') {
          const num = Number(b.num); const ch = project.chapters.find(c => c.num === num);
          if (!ch) return json(res, 400, { error: '请先在细纲中创建该章' });
        }
        sendSse('start', { projectId: id, kind, num: b.num });
        let full = '';
        if (kind === 'setting') full = await GEN.setting(project, ac.signal);
        else if (kind === 'setting_item') full = await GEN.settingItem(project, b.key, ac.signal);
        else if (kind === 'outline') full = await GEN.outline(project, ac.signal);
        else if (kind === 'chapter_plan') full = await GEN.chapterPlan(project, Number(b.num), ac.signal);
        else if (kind === 'chapter') full = await GEN.chapter(project, Number(b.num), ac.signal, b.mode || 'write');
        if (kind === 'setting') { const s = parseJsonLoose(full); updateProject(id, { settings: s, status: 'setting' }); sendSse('done', { kind }); return json(res, 200, { ok: true, settings: s }); }
        if (kind === 'setting_item') { const s = { ...project.settings, [b.key]: parseJsonLoose(full, true) }; updateProject(id, { settings: s }); sendSse('done', { kind }); return json(res, 200, { ok: true, settings: s }); }
        if (kind === 'outline') { const o = parseJsonLoose(full); applyOutline(id, o); sendSse('done', { kind }); return json(res, 200, { ok: true }); }
        if (kind === 'chapter_plan') { const plan = parseJsonLoose(full); upsertChapter(id, Number(b.num), { plan, title: plan.title || '', status: 'planned' }); updateProject(id, { status: 'chapter' }); sendSse('done', { kind, num: b.num }); return json(res, 200, loadProject(id)); }
        if (kind === 'chapter') {
          const content = (b.mode === 'append' && (project.chapters.find(c => c.num === Number(b.num))?.content || '').trim())
            ? project.chapters.find(c => c.num === Number(b.num)).content.replace(/\s+$/, '') + '\n\n' + full.trim()
            : full;
          upsertChapter(id, Number(b.num), { content, status: 'draft' });
          updateProject(id, { status: 'chapter' });
          sendSse('done', { kind, num: b.num });
          return json(res, 200, loadProject(id));
        }
      }
      if (action === 'confirm' && req.method === 'POST') {
        const b = await readBody(req); const num = Number(b.num);
        const ch = project_chapter(id, num); if (!ch) return json(res, 400, { error: '章节不存在' });
        upsertChapter(id, num, { status: 'confirmed' });
        const project = loadProject(id);
        // 确认后自动更新状态（失败不阻塞确认，可手动重试）
        try { const st = await GEN.updateState(project, num, ch.content, null); updateProject(id, { state: st, status: 'chapter' }); } catch (e) { sendSse('warn', { message: '状态更新失败：' + e.message }); }
        return json(res, 200, loadProject(id));
      }
      if (action === 'export-all' && req.method === 'GET') {
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(project.title + '.txt')}` });
        return res.end(buildExportAll(project));
      }
      if (action === 'export' && req.method === 'GET') {
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        const parts = [project.title, '', ...(project.chapters.map(c => `第${c.num}章 ${c.title}\n\n${c.content}\n`))];
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(project.title + '.txt')}` });
        return res.end(parts.join('\n\n'));
      }
    }
    // 静态文件
    let file = p === '/' ? '/index.html' : p;
    const fp = path.normalize(path.join(ROOT, 'public', file));
    if (!fp.startsWith(path.join(ROOT, 'public'))) return json(res, 403, { error: '禁止访问' });
    if (!fs.existsSync(fp) || fs.statSync(fp).isDirectory()) return json(res, 404, { error: '未找到' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
    return res.end(fs.readFileSync(fp));
  } catch (e) {
    if (e.name === 'AbortError') return json(res, 499, { error: '已取消' });
    return json(res, 500, { error: e.message || String(e) });
  }
});
function project_chapter(id, num) { return db.prepare('SELECT * FROM chapters WHERE project_id = ? AND num = ?').get(id, num); }
function applyOutline(id, outline) {
  const volumes = Array.isArray(outline.volumes) ? outline.volumes : [];
  const chapters = Array.isArray(outline.chapters) ? outline.chapters : [];
  db.prepare("DELETE FROM chapters WHERE project_id = ? AND status = 'planned'").run(id);
  for (const c of chapters) {
    if (!Number.isInteger(c.num)) continue;
    const existing = db.prepare('SELECT * FROM chapters WHERE project_id = ? AND num = ?').get(id, c.num);
    if (existing && existing.status !== 'planned') continue; // 已写正文/已确认的章节细纲保留
    upsertChapter(id, c.num, { title: c.title || '', plan: { core: c.core || c.event || '', conflict: c.conflict || '', hook: c.hook || '' }, status: 'planned' });
  }
  updateProject(id, { outline: { volumes, chapters }, status: 'outline' });
}
server.listen(PORT, HOST, () => console.log(`AI 小说创作台已启动: http://${HOST}:${PORT}`));
