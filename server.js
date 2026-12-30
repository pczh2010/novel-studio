// AI 小说创作台 · 本地单用户服务（Node ≥ 22，零依赖）
// 职责：SQLite 持久化、静态页面、OpenAI 协议 /chat/completions 流式转发
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = __dirname;
const DATA_DIR = process.env.NOVEL_DATA_DIR || path.join(ROOT, 'data');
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
  if (fields.title !== undefined && !String(fields.title).trim()) delete fields.title;
  if (fields.target_words !== undefined) fields.target_words = Math.min(20000, Math.max(100, Number(fields.target_words) || 2500));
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
  let status = data.status ?? (existing ? existing.status : 'planned');
  if (status === 'planned' && String(content).trim()) status = 'draft';
  if (existing) {
    db.prepare('UPDATE chapters SET title=?, plan_json=?, content=?, words=?, status=?, updated_at=? WHERE id=?')
      .run(title, JSON.stringify(plan || {}), content, countWords(content), status, now(), existing.id);
  } else {
    db.prepare('INSERT INTO chapters(project_id, num, title, plan_json, content, words, status, updated_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(projectId, num, title, JSON.stringify(plan || {}), content, countWords(content), status, now());
  }
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now(), projectId);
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
    push('主要人物', s.characters.map(c => `- ${c.name || ''}（${c.role || ''}）：性格 ${c.personality || ''}；动机 ${c.motivation || ''}；关系 ${c.relations || ''}；实景戏计划 ${c.scenePlan || ''}`).join('\n'));
  }
  push('主线冲突', s.mainConflict);
  push('爽点节奏', s.pacing);
  push('主题定调', s.theme);
  push('避坑禁忌', s.taboos);
  push('结尾定调', s.ending);
  push('设定备注', s.notes);
  push('数值账本', s.ledger);
  push('禁用句式', s.bannedPhrases);
  return lines.join('\n\n');
}

// ---------- 质量检查（数值账本/细纲/出场/主动性/套话/时间线/伏笔） ----------
const DEFAULT_BANNED = ['心里那根弦','绷了一早上的弦','脑子里嗡了一下','脑子嗡的一声','凉飕飕的','心头一震','瞳孔骤缩','嘴角勾起一抹','空气仿佛凝固','时间仿佛静止','不由得倒吸一口凉气'];
const PLAN_MIN_CHARS = 60;
function planText(plan){ return [plan?.core,plan?.conflict,plan?.hook,plan?.event].filter(Boolean).join(''); }
function bannedList(project){
  const raw = project.settings?.bannedPhrases;
  if (Array.isArray(raw)) return raw.filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) return raw.split(/[\n,，、]/).map(x=>x.trim()).filter(Boolean);
  return DEFAULT_BANNED;
}
function ledgerRules(project){
  const raw = project.settings?.ledger;
  const text = typeof raw === 'string' ? raw : (raw?.rules || '');
  const rules=[];
  for (const line of String(text).split('\n')){
    const m = line.match(/(.+?)\s*(?:->|→|=)\s*(.+?)\s*[x×*]\s*([\d.]+)/);
    if (m) rules.push({from:m[1].trim(), to:m[2].trim(), ratio:Number(m[3])});
  }
  return rules;
}
// 抽取「标签 +数字 / 标签数字->数字」类数值变动
function extractNumbers(content){
  const out={};
  const re=/([\u4e00-\u9fa5A-Za-z]{2,8}?)(?:增量|变化)?\s*(?:[+＋]\s*([\d.]+)%?|[:：]?\s*([\d.]+)\s*(?:→|->)\s*([\d.]+))/g;
  let m; while((m=re.exec(content||''))){
    const label=m[1].replace(/^(?:的|了|为|是)/,'');
    const delta = m[2]!==undefined ? Number(m[2]) : Number(m[4])-Number(m[3]);
    if (label && isFinite(delta)) (out[label] ||= []).push(delta);
  }
  return out;
}
function charStats(project){
  const chars=(project.settings?.characters||[]).filter(c=>c.name);
  return chars.map(c=>{
    let lastAppear=0,lastScene=0,mentions=0,dialogues=0;
    for (const ch of project.chapters){
      const text=ch.content||''; if(!text) continue;
      const cnt=text.split(c.name).length-1; if(!cnt) continue;
      mentions+=cnt; lastAppear=ch.num;
      // 实景：名字附近80字内有对话引号
      const sceneRe=new RegExp(c.name+'.{0,12}(说|道|问|喊)','s');
      if(sceneRe.test(text)){lastScene=ch.num;dialogues++;}
    }
    return {name:c.name,role:c.role||'',scenePlan:c.scenePlan||'',lastAppear,lastScene,mentions,dialogues};
  });
}
function checkProject(project, num){
  const issues=[]; const add=(level,type,msg)=>issues.push({level,type,msg});
  const written=project.chapters.filter(c=>(c.content||'').trim());
  const maxWritten=written.length?Math.max(...written.map(c=>c.num)):0;
  const targets=num?[project.chapters.find(c=>c.num===num)].filter(Boolean):project.chapters;
  for (const ch of targets){
    if (planText(ch.plan).replace(/\s/g,'').length < PLAN_MIN_CHARS)
      add('error','细纲',`第${ch.num}章细纲不足${PLAN_MIN_CHARS}字（现${planText(ch.plan).replace(/\s/g,'').length}字），禁止生成正文，先补细纲或一键批量生成细纲草稿`);
    const content=ch.content||'';
    if (content.trim()){
      for (const phrase of bannedList(project)){
        const n=content.split(phrase).length-1;
        if(n) add('warn','套话',`第${ch.num}章命中禁用句式「${phrase}」×${n}`);
      }
      const sysCount=(content.match(/判定[:：]/g)||[]).length;
      if(sysCount>=4) add('warn','套话',`第${ch.num}章系统词条「判定：」重复${sysCount}次，需变体句式或让系统说人话`);
      // 数值账本核对
      const nums=extractNumbers(content);
      for (const r of ledgerRules(project)){
        const fromKey=Object.keys(nums).find(k=>k.includes(r.from)||r.from.includes(k));
        const toKey=Object.keys(nums).find(k=>k.includes(r.to)||r.to.includes(k));
        if(fromKey&&toKey){
          const expect=nums[fromKey][0]*r.ratio, actual=nums[toKey][0];
          if(Math.abs(expect-actual)>0.011) add('error','数值账本',`第${ch.num}章数值对不上：${r.from}变动${nums[fromKey][0]}，按账本${r.to}应为${expect}，正文写${actual}`);
        }
      }
      // 主角主动性
      const hero=(project.settings?.characters||[])[0]?.name||'';
      const activeMarkers=['决定','选择','主动','试探','故意','抛','拒绝','坦白','反击','出手'];
      const activeCount=activeMarkers.reduce((a,w)=>a+(content.split(w).length-1),0);
      if(!ch.plan?.activeChoice && activeCount<2)
        add('warn','主动性',`第${ch.num}章主角${hero?'「'+hero+'」':''}主动行动不足（标记${activeCount}处、细纲未填主动选择），至少安排一次主动选择`);
    }
    // 时间线衔接
    const prev=project.chapters.find(c=>c.num===ch.num-1);
    if(prev && ch.plan?.countdown && prev.plan?.countdown){
      const toMin=v=>{const m=String(v).match(/(\d+)[:：](\d+)/);return m?Number(m[1])*60+Number(m[2]):null;};
      const a=toMin(prev.plan.countdown),b=toMin(ch.plan.countdown);
      const dayJump=/第二天|次日|隔天|翌日/.test((ch.plan.storyTime||'')+(content.slice(0,200)));
      if(a!==null&&b!==null&&dayJump&&a-b<720)
        add('error','时间线',`第${ch.num}章时间逻辑异常：已跨到第二天，倒计时却只从${prev.plan.countdown}走到${ch.plan.countdown}（${a-b}分钟）`);
      if(a!==null&&b!==null&&b>a) add('warn','时间线',`第${ch.num}章倒计时比上章变大（${prev.plan.countdown}→${ch.plan.countdown}），确认是否重置`);
    }
  }
  // 人物出场
  for (const st of charStats(project)){
    if(maxWritten>=3 && st.lastAppear && maxWritten-st.lastAppear>=3)
      add('warn','人物出场',`「${st.name}」已连续${maxWritten-st.lastAppear}章未出场（最后第${st.lastAppear}章），安排实景戏${st.scenePlan?'，计划：'+st.scenePlan:'，且人物卡未填实景戏计划'}`);
    if(st.mentions>0 && st.lastScene===0)
      add('warn','人物出场',`「${st.name}」只有提及（${st.mentions}次）从无实景台词，是数字不是人，尽快给一场实景戏`);
    if(!st.scenePlan) add('info','人物出场',`「${st.name}」人物卡未填实景戏计划`);
  }
  // 伏笔超期
  for (const f of (project.state?.foreshadows||[])){
    const due=Number(f.planChapter||f.resolveChapter);
    if(due && !f.resolved && maxWritten>due)
      add('warn','伏笔',`伏笔「${f.desc}」计划第${due}章回收，现已写到第${maxWritten}章未回收`);
    if(!due && f.desc) add('info','伏笔',`伏笔「${f.desc}」未填计划回收章`);
  }
  for (const ch of targets) if((ch.content||'').trim()) issues.push(...postCheck(project, ch.num));
  const summary={error:issues.filter(i=>i.level==='error').length,warn:issues.filter(i=>i.level==='warn').length,info:issues.filter(i=>i.level==='info').length};
  summary.verdict = summary.error? '不通过' : summary.warn? '警告' : '通过';
  return {issues, summary, charStats:charStats(project), maxWritten};
}

// ---------- 生成后检查：一致性 / 连贯 / 重复 ----------
function paragraphs(text){ return (text||'').split(/\n+/).map(x=>x.trim()).filter(x=>x.length>=12); }
function ngrams(text,n=8){ const t=(text||'').replace(/\s/g,''); const set=new Set(); for(let i=0;i+n<=t.length;i++) set.add(t.slice(i,i+n)); return set; }
function postCheck(project, num){
  const issues=[]; const add=(level,type,msg,para,suggest)=>issues.push({level,type,msg,chapter:num,paragraph:para||null,suggest:suggest||''});
  const ch=project.chapters.find(c=>c.num===num); if(!ch||!(ch.content||'').trim()) return issues;
  const prev=project.chapters.find(c=>c.num===num-1);
  const paras=paragraphs(ch.content);
  // 一致性：人物称呼/状态与设定集、状态表比对
  const known=new Set([...(project.settings?.characters||[]).map(c=>c.name),...(project.state?.characters||[]).map(c=>c.name)].filter(Boolean));
  for(const st of (project.state?.characters||[])){
    if(st.name && st.location && ch.content.includes(st.name)){
      const locWords=String(st.location).split(/[，,、\s]/).filter(w=>w.length>=2);
      // 状态表位置与本章场景明显冲突的粗检：本章出现异地词且无移动交代
      if(locWords.length && !locWords.some(w=>ch.content.includes(w)) && !/(来到|回到|赶到|出发|路上|抵达)/.test(ch.content))
        add('warn','一致性',`「${st.name}」状态表位置「${st.location}」在本章未出现且无移动交代，确认是否瞬移`,null,'补一句移动交代，或更新状态表位置');
    }
  }
  // 连贯：上章钩子是否接住
  if(prev?.plan?.hook){
    const hookWords=String(prev.plan.hook).replace(/[，。！？、；：「」""\s]/g,'');
    const keys=[]; for(let i=0;i+3<=hookWords.length;i+=3) keys.push(hookWords.slice(i,i+3));
    const head=ch.content.slice(0,600);
    if(keys.length && !keys.some(k=>head.includes(k)))
      add('warn','连贯',`本章开头600字未接住上章钩子「${prev.plan.hook}」`,1,'开头回扣上章钩子的关键人/事/物');
  }
  if(prev?.content){
    const prevTail=prev.content.slice(-200), head=ch.content.slice(0,200);
    const sceneWords=['第二天','次日','翌日','与此同时','另一边','回到','来到','清晨','夜里','傍晚'];
    if(!sceneWords.some(w=>head.includes(w))){ 
      const a=ngrams(prevTail,6), b=ngrams(head,6);
      const overlap=[...b].filter(x=>a.has(x)).length/Math.max(1,b.size);
      if(overlap<0.02) add('info','连贯','与上章结尾衔接弱（无时间/场景交代且文本重叠低）',1,'加一句时间或场景过渡');
    }
  }
  // 重复：段落/句式与前文章节比对（8字片段重叠率）
  const prevChapters=project.chapters.filter(c=>c.num<num&&(c.content||'').trim()).slice(-20);
  if(prevChapters.length){
    const prevGrams=new Map();
    for(const pc of prevChapters) for(const g of ngrams(pc.content,8)) if(!prevGrams.has(g)) prevGrams.set(g,pc.num);
    paras.forEach((para,i)=>{
      const gs=ngrams(para,8); if(gs.size<10) return;
      let hit=0,from=null;
      for(const g of gs){ if(prevGrams.has(g)){hit++;from=prevGrams.get(g);} }
      const ratio=hit/gs.size;
      if(ratio>0.35) add('error','重复',`第${i+1}段与第${from}章高度重复（8字片段重叠${Math.round(ratio*100)}%）`,i+1,'重写该段，换场景细节与句式');
      else if(ratio>0.18) add('warn','重复',`第${i+1}段与第${from}章有重复迹象（重叠${Math.round(ratio*100)}%）`,i+1,'检查是否为有意呼应，否则改写');
    });
    // 章内段落自重复
    const seen=new Map();
    paras.forEach((para,i)=>{ const key=para.slice(0,30); if(seen.has(key)) add('warn','重复',`第${i+1}段与本章第${seen.get(key)}段开头重复`,i+1,'合并或改写'); else seen.set(key,i+1); });
  }
  return issues;
}

function checkPromptBlock(project, num){
  const ch=project.chapters.find(c=>c.num===num);
  const lines=['【生成硬性要求·质量检查】'];
  const ledger=project.settings?.ledger;
  if(ledger) lines.push('数值账本（所有数值变动必须按此换算，结算前先算账）：\n'+(typeof ledger==='string'?ledger:JSON.stringify(ledger)));
  lines.push('禁用句式（一个都不许出现）：'+bannedList(project).join('、'));
  lines.push('系统提示/词条句式必须变体，不要反复用「判定：……（变体：……）」，可让系统偶尔说人话。');
  lines.push('主角本章至少有一次主动选择（主动试探/拒绝/坦白/反击等），不能全程被系统推着走'+(ch?.plan?.activeChoice?`，细纲定的主动选择是：${ch.plan.activeChoice}`:'')+'。');
  if(ch?.plan?.storyTime) lines.push('本章故事内时间：'+ch.plan.storyTime+(ch.plan.countdown?`，倒计时：${ch.plan.countdown}（与上章衔接，跨天倒计时必须相应减少）`:''));
  const due=(project.state?.foreshadows||[]).filter(f=>Number(f.planChapter||f.resolveChapter)===num&&!f.resolved);
  if(due.length) lines.push('本章计划回收伏笔：'+due.map(f=>f.desc).join('；'));
  const absent=charStats(project).filter(st=>st.lastScene&&num-st.lastScene>=3);
  if(absent.length) lines.push('久未实景出场人物（本章尽量安排实景台词）：'+absent.map(st=>st.name).join('、'));
  return lines.join('\n');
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
    return list.slice(0, 3).map(x => typeof x === 'string' ? { title: '', summary: x } : { title: String(x?.title||''), summary: String(x?.summary||x?.idea||'') });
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
        remaining_words: Math.max(300, (project.target_words || 2500) - countWords(ch.content)), checks: checkPromptBlock(project, num),
      });
      return chatStream({ kind: 'chapter', messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }], onDelta: s => sendSse('delta', { text: s }), signal });
    }
    const usr = renderPrompt('chapter_user', {
      num, title: ch.title, plan: JSON.stringify(ch.plan || {}, null, 2),
      setting: settingSummary(project), state: JSON.stringify(project.state || {}),
      prevTitle: prev ? prev.title : '（无）', prevEnding: prev ? (prev.content || '').slice(-800) : '',
      target_words: project.target_words || 2500, checks: checkPromptBlock(project, num),
    });
    return chatStream({ kind: 'chapter', messages: [{ role: 'system', content: sys }, { role: 'user', content: usr }], onDelta: s => sendSse('delta', { text: s }), signal });
  },

  async chapterBatch(projectId, start, count, signal) {
    // 一次生成连续N章：整体注入10章细纲/账本/时间线/伏笔/人物状态，逐章调用携带前文摘要与账本状态
    const project = loadProject(projectId);
    const nums = Array.from({length: count}, (_, i) => start + i);
    const chapters = nums.map(n => project.chapters.find(c => c.num === n));
    const missing = nums.filter((n, i) => !chapters[i]);
    if (missing.length) throw new Error('章节不存在: ' + missing.join(','));
    const thin = chapters.filter(c => planText(c.plan).replace(/\s/g,'').length < PLAN_MIN_CHARS).map(c => c.num);
    if (thin.length) throw new Error(`第${thin.join('、')}章细纲不足${PLAN_MIN_CHARS}字，已拦截批量生成。先补细纲或一键批量生成细纲草稿。`);
    const batchOutline = chapters.map(c => `第${c.num}章 ${c.title}：${JSON.stringify(c.plan||{})}`).join('\n');
    let rolling = ''; // 前文摘要+账本状态滚动携带，防上下文丢失
    const prev0 = project.chapters.find(c => c.num === start - 1);
    if (prev0?.content) rolling = `起始章前文结尾：${prev0.content.slice(-800)}`;
    const done = [];
    for (const num of nums) {
      const cur = loadProject(projectId);
      const ch = cur.chapters.find(c => c.num === num);
      const style = cur.style || {};
      const sys = renderPrompt('chapter_system', { genre: cur.genre, style_features: style.features || '（无特殊要求）', style_authors: style.authors || '（无）' });
      const usr = [
        `【批量连贯生成】本次连续生成第${start}–${start+count-1}章，现在写第${num}章。必须与前后章衔接：上章结尾钩子接本章开头、数值按账本连续结算、故事时间连续推进、伏笔按计划回收。`,
        `【本批${count}章细纲全览】\n${batchOutline}`,
        `【设定集摘要】\n${settingSummary(cur)}`,
        `【人物状态/伏笔/时间线】\n${JSON.stringify(cur.state||{})}`,
        `【前文滚动摘要与账本状态】\n${rolling || '（无）'}`,
        `【本章细纲】第${num}章 ${ch.title}\n${JSON.stringify(ch.plan||{}, null, 2)}`,
        checkPromptBlock(cur, num),
        `请写出第${num}章正文，约${cur.target_words||2500}字。只输出正文。`,
      ].join('\n\n');
      sendSse('batch', { num, start, count, phase: 'writing' });
      const full = await chatStream({ kind: 'chapter', messages: [{role:'system',content:sys},{role:'user',content:usr}], onDelta: t => sendSse('delta', { text: t, num }), signal });
      upsertChapter(projectId, num, { content: full, status: 'draft' });
      const numsExtracted = extractNumbers(full);
      rolling += `\n第${num}章《${ch.title}》结尾：${full.slice(-500)}\n本章数值变动：${JSON.stringify(numsExtracted)}`;
      if (rolling.length > 6000) rolling = rolling.slice(-6000);
      done.push(num);
      sendSse('batch', { num, start, count, phase: 'done' });
    }
    updateProject(projectId, { status: 'chapter' });
    const pr = loadProject(projectId);
    pr.check = checkProject(pr, null);
    pr.batchReport = { start, count, generated: done, issues: pr.check.issues, charStats: pr.check.charStats };
    return pr;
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

// ---------- 梗概导入：解析 / 预览 / 合并 ----------
const cleanMd = s => String(s || '').replace(/\*\*/g, '').trim();
function splitSections(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const sections = []; let cur = { heading: '', level: 0, body: [] };
  for (const line of lines) {
    const m = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (m) { sections.push(cur); cur = { heading: cleanMd(m[2]), level: m[1].length, body: [] }; }
    else cur.body.push(line);
  }
  sections.push(cur);
  return sections.map(s => ({ heading: s.heading, level: s.level, body: s.body.join('\n').trim() })).filter(s => s.heading || s.body);
}
function parseVolumesFromText(body, volumes, seen) {
  // 表格行 | 第一卷 | 四川乡下童年 | 第1-120章 | 120 |
  for (const line of String(body).split('\n')) {
    const cells = line.split('|').map(x => cleanMd(x)).filter(Boolean);
    if (cells.length >= 3 && /第.+卷/.test(cells[0]) && !/^-+$/.test(cells[0])) {
      const range = cells.find(c => /第\s*\d+\s*[-–—~]\s*\d+\s*章/.test(c)) || '';
      const title = cells[1] || cells[0];
      const key = title + range;
      if (!seen.has(key)) { seen.add(key); volumes.push({ index: volumes.length + 1, title, summary: range ? `章节范围：${range}` : '', chapterRange: range }); }
    }
  }
}
function parseSynopsis(text) {
  const raw = String(text || '').trim();
  if (!raw) throw new Error('导入内容为空');
  if (raw.length > 500000) throw new Error('导入内容过长（上限50万字）');
  const sections = splitSections(raw);
  const draft = { title: '', idea: '', genre: '', target_words: 2500,
    settings: { world: '', factions: '', powerSystem: '', mainConflict: '', pacing: '', theme: '', taboos: '', ending: '', notes: '', ledger: '', bannedPhrases: '', characters: [] },
    outline: { volumes: [] }, style: { authors: '', features: '' }, foreshadows: [], sections: [] };
  const volSeen = new Set();
  const appendNote = (heading, body) => { draft.settings.notes += (draft.settings.notes ? '\n\n' : '') + `【${heading}】\n${body}`; };
  const appendField = (obj, key, body) => { obj[key] = obj[key] ? obj[key] + '\n\n' + body : body; };
  for (const sec of sections) {
    const h = sec.heading, body = sec.body;
    let mapped = '设定档案备注';
    if (sec.level === 1 && h) {
      const m = h.match(/《([^》]+)》/); draft.title = m ? m[1] : h.replace(/^(故事梗概|梗概)[:：]?\s*/, '');
      mapped = '书名'; if (body) appendNote(h, body);
    } else if (/一句话梗概|梗概|创意|简介/.test(h) && !/1000|总梗概|卷/.test(h)) { appendField(draft, 'idea', cleanMd(body)); mapped = '创意/梗概'; }
    else if (/主题|总定调|定调/.test(h) && !/结尾/.test(h)) { appendField(draft.settings, 'theme', body); mapped = '设定·主题定调'; }
    else if (/结尾|结局/.test(h)) { appendField(draft.settings, 'ending', body); mapped = '设定·结尾定调'; }
    else if (/避坑|禁忌|雷区|不要写/.test(h)) { appendField(draft.settings, 'taboos', body); mapped = '设定·避坑禁忌'; }
    else if (/文风|风格/.test(h)) {
      appendField(draft.style, 'features', body); mapped = '文风档案';
      const am = body.match(/参考\s*([^\s（(，,。]+)/); if (am && !draft.style.authors) draft.style.authors = am[1];
    }
    else if (/伏笔/.test(h)) {
      mapped = '伏笔清单';
      for (const line of body.split('\n')) {
        const t = cleanMd(line.replace(/^[-*]\s*/, ''));
        if (t && !/^伏笔/.test(t)) draft.foreshadows.push({ desc: t, plantedChapter: '', planChapter: '' });
      }
      if (!draft.foreshadows.length && body) appendNote(h, body);
    }
    else if (/第.+卷/.test(h)) {
      mapped = '大纲·分卷';
      const rangeM = h.match(/第\s*\d+\s*[-–—~]\s*\d+\s*章/);
      const title = h.replace(/[（(].*$/, '').replace(/^第.+?卷\s*/, '').trim() || h;
      const key = title + (rangeM ? rangeM[0] : '');
      const existing = draft.outline.volumes.find(v => (v.title + (v.chapterRange || '')) === key || v.title === title);
      if (existing) { existing.summary = (existing.chapterRange ? `章节范围：${existing.chapterRange}\n` : '') + body; }
      else { volSeen.add(key); draft.outline.volumes.push({ index: draft.outline.volumes.length + 1, title, summary: (rangeM ? `章节范围：${rangeM[0]}\n` : '') + body, chapterRange: rangeM ? rangeM[0] : '' }); }
    }
    else if (/卷目|章数分配|1000章|大纲|故事结构|结构/.test(h)) {
      mapped = '大纲·分卷';
      const before = draft.outline.volumes.length;
      parseVolumesFromText(body, draft.outline.volumes, volSeen);
      // 编号阶段列表 1. **农村童年**：... 也认作分卷
      for (const line of body.split('\n')) {
        const m = line.match(/^\d+[.、]\s*\*\*(.+?)\*\*[:：]?\s*(.*)$/);
        if (m && !draft.outline.volumes.some(v => v.title === m[1])) draft.outline.volumes.push({ index: draft.outline.volumes.length + 1, title: m[1], summary: m[2] || '', chapterRange: '' });
      }
      const rest = body.split('\n').filter(l => !l.trim().startsWith('|') && !/^\d+[.、]\s*\*\*/.test(l)).join('\n').trim();
      if (rest && draft.outline.volumes.length === before) appendNote(h, body);
      else if (rest) appendNote(h, rest);
    }
    else if (/主角|主人公/.test(h)) {
      mapped = '人物卡·主角';
      const nm = cleanMd(body).match(/名字[:：]\s*([^\s（(，。]+)/);
      draft.settings.characters.push({ name: nm ? nm[1] : '主角', role: '主角', personality: body, motivation: '', relations: '', arc: '', scenePlan: '' });
    }
    else if (/人物|角色|配角/.test(h)) {
      mapped = '人物卡';
      const lines = body.split('\n').filter(l => l.trim());
      let added = 0;
      for (const line of lines) {
        const m = cleanMd(line.replace(/^[-*]\s*/, '')).match(/^([^：:，,（(]{2,8})[：:（(]\s*(.*)$/);
        if (m) { draft.settings.characters.push({ name: m[1], role: '', personality: m[2], motivation: '', relations: '', arc: '', scenePlan: '' }); added++; }
      }
      if (!added && body) appendNote(h, body);
    }
    else if (/地点|地图|人生轨迹|场景|势力/.test(h)) {
      mapped = '设定·地图与势力';
      // 地点段里混入的编号阶段列表拆去分卷
      const stageLines = [], restLines = [];
      for (const line of body.split('\n')) (/^\d+[.、]\s*\*\*/.test(line) ? stageLines : restLines).push(line);
      appendField(draft.settings, 'factions', restLines.join('\n').trim());
      for (const line of stageLines) {
        const m = line.match(/^\d+[.、]\s*\*\*(.+?)\*\*[:：]?\s*(.*)$/);
        if (m && !draft.outline.volumes.some(v => v.title === m[1])) draft.outline.volumes.push({ index: draft.outline.volumes.length + 1, title: m[1], summary: m[2] || '', chapterRange: '' });
      }
      if (stageLines.length) mapped += ' + 大纲·分卷';
    }
    else if (/世界|背景/.test(h)) { appendField(draft.settings, 'world', body); mapped = '设定·背景世界'; }
    else if (/修仙|力量|体系|书页|系统|金手指|能力/.test(h)) { appendField(draft.settings, 'powerSystem', body); mapped = '设定·力量体系'; }
    else if (/冲突|主线/.test(h)) { appendField(draft.settings, 'mainConflict', body); mapped = '设定·主线冲突'; }
    else if (/节奏|爽点/.test(h)) { appendField(draft.settings, 'pacing', body); mapped = '设定·爽点节奏'; }
    else if (/数值|账本/.test(h)) { appendField(draft.settings, 'ledger', body); mapped = '设定·数值账本'; }
    else if (/禁用|套话/.test(h)) { appendField(draft.settings, 'bannedPhrases', body); mapped = '设定·禁用句式'; }
    else if (h && body) {
      // 像「三花娘娘（大猫）」这类具名小节认作人物卡；其余进备注
      const nameM = h.match(/^([^\s（(]{2,8})[（(]/);
      if (nameM && /猫|娘娘|先生|小姐|师父|师傅/.test(h)) {
        mapped = '人物卡';
        draft.settings.characters.push({ name: nameM[1], role: h, personality: body, motivation: '', relations: '', arc: '', scenePlan: '' });
      } else appendNote(h, body);
    } else if (body) { appendNote('导入备注', body); }
    draft.sections.push({ heading: h || '（无标题）', mapped, chars: body.length, preview: body.slice(0, 120) });
  }
  // 同一份梗概里既有编号阶段列表又有带章数范围的卷表时，以卷表为准，避免重复分卷
  if (draft.outline.volumes.some(v => v.chapterRange) && draft.outline.volumes.length > draft.outline.volumes.filter(v => v.chapterRange).length) {
    draft.outline.volumes = draft.outline.volumes.filter(v => v.chapterRange || (v.summary || '').length > 200);
  }
  draft.outline.volumes.forEach((v, i) => v.index = i + 1);
  if (!draft.idea && draft.settings.theme) { draft.idea = draft.settings.theme.split('\n')[0].replace(/^[-*]\s*/, ''); draft.ideaFallback = true; }
  const all = raw;
  draft.genre = /日常|治愈/.test(all) && /修仙|成仙/.test(all) ? '都市日常·治愈仙侠' : /玄幻/.test(all) ? '玄幻' : /都市/.test(all) ? '都市' : /仙侠|修仙/.test(all) ? '仙侠' : /悬疑/.test(all) ? '悬疑' : '';
  return draft;
}
function mergeImport(project, draft, selected) {
  // 追加合并：不覆盖已有内容；同名人物/同名分卷/同描述伏笔报冲突并跳过（内容进备注）
  const sel = k => !selected || selected.includes(k);
  const report = { added: [], conflicts: [], skipped: [] };
  const settings = { ...(project.settings || {}) };
  const appendText = (obj, key, val, label) => {
    if (!val || !String(val).trim()) return;
    const cur = typeof obj[key] === 'string' ? obj[key] : (obj[key] ? JSON.stringify(obj[key]) : '');
    if (cur.includes(String(val).slice(0, 60))) { report.skipped.push(label + '（已存在相同内容）'); return; }
    obj[key] = cur ? cur + '\n\n【导入追加】\n' + val : val;
    report.added.push(label);
  };
  if (sel('idea') && !(draft.ideaFallback && project.idea)) appendText(project, 'idea', draft.idea, '创意/梗概');
  if (sel('genre') && draft.genre && !project.genre) { project.genre = draft.genre; report.added.push('题材'); }
  if (sel('settings')) {
    for (const k of ['world','factions','powerSystem','mainConflict','pacing','theme','taboos','ending','notes','ledger','bannedPhrases'])
      appendText(settings, k, draft.settings?.[k], '设定·' + k);
    const chars = Array.isArray(settings.characters) ? [...settings.characters] : [];
    for (const c of (draft.settings?.characters || [])) {
      const exist = chars.find(x => x.name && x.name === c.name);
      if (exist) {
        if ((exist.personality || '').includes((c.personality || '').slice(0, 40))) report.skipped.push(`人物「${c.name}」（已存在）`);
        else { report.conflicts.push(`人物「${c.name}」已存在，未覆盖，导入内容已追加到设定备注`); appendText(settings, 'notes', `【导入人物·${c.name}】\n${c.personality || ''}`, '设定备注'); }
      } else { chars.push(c); report.added.push(`人物「${c.name}」`); }
    }
    settings.characters = chars;
  }
  project.settings = settings;
  if (sel('outline')) {
    const outline = { ...(project.outline || {}) };
    const volumes = Array.isArray(outline.volumes) ? [...outline.volumes] : [];
    for (const v of (draft.outline?.volumes || [])) {
      const exist = volumes.find(x => x.title === v.title);
      if (exist) {
        const existBody = (exist.summary || '').replace(/章节范围：[^\n]*\n?/, '').trim();
        if (existBody.length < 50 && (v.summary || '').length > (exist.summary || '').length) { exist.summary = v.summary; report.added.push(`补全分卷「${v.title}」详情`); }
        else if ((exist.summary || '').length >= (v.summary || '').length) report.skipped.push(`分卷「${v.title}」（已有更完整内容）`);
        else { report.conflicts.push(`分卷「${v.title}」已存在，未覆盖；导入版更长，已追加到设定备注`); appendText(settings, 'notes', `【导入分卷·${v.title}】\n${v.summary}`, '设定备注'); }
      } else { volumes.push({ ...v, index: volumes.length + 1 }); report.added.push(`分卷「${v.title}」`); }
    }
    outline.volumes = volumes; project.outline = outline;
  }
  if (sel('style') && draft.style?.features) {
    const style = { ...(project.style || {}) };
    if (!style.features) { project.style = { authors: draft.style.authors || '', features: draft.style.features, source: 'import' }; report.added.push('文风档案'); }
    else if (!style.features.includes(draft.style.features.slice(0, 60))) { report.conflicts.push('文风档案已存在，未覆盖，导入内容已追加到设定备注'); appendText(settings, 'notes', `【导入文风】\n${draft.style.features}`, '设定备注'); }
  }
  if (sel('foreshadows') && draft.foreshadows?.length) {
    const state = { characters: [], foreshadows: [], timeline: [], ...(project.state || {}) };
    for (const f of draft.foreshadows) {
      if (state.foreshadows.some(x => x.desc === f.desc)) report.skipped.push('伏笔（已存在）');
      else { state.foreshadows.push(f); report.added.push('伏笔'); }
    }
    project.state = state;
  }
  return report;
}

// ---------- HTTP ----------
function sendSse(event, data) { sseClients.forEach(res => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)); }
const sseClients = new Set();

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > 20e6) { reject(new Error('请求体过大')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => { const data = Buffer.concat(chunks).toString('utf8'); try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('请求体不是合法 JSON')); } });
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

    if (p === '/api/import/preview' && req.method === 'POST') {
      const b = await readBody(req);
      return json(res, 200, parseSynopsis(b.text || ''));
    }
    if (p === '/api/projects/import' && req.method === 'POST') {
      const b = await readBody(req);
      const draft = b.draft || parseSynopsis(b.text || '');
      const r = db.prepare('INSERT INTO projects(title, idea, genre, target_words, settings_json, outline_json, style_json, state_json, status) VALUES(?,?,?,?,?,?,?,?,?)')
        .run(String(b.title || draft.title || '未命名作品').trim() || '未命名作品', draft.idea || '', draft.genre || '', Number(draft.target_words) || 2500,
          JSON.stringify(draft.settings || {}), JSON.stringify(draft.outline || {}), JSON.stringify(draft.style || {}),
          JSON.stringify({ characters: [], foreshadows: draft.foreshadows || [], timeline: [] }),
          draft.outline?.volumes?.length ? 'outline' : 'setting');
      return json(res, 200, loadProject(Number(r.lastInsertRowid)));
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
      if (action === 'import' && req.method === 'POST') {
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        const b = await readBody(req);
        const draft = b.draft || parseSynopsis(b.text || '');
        const report = mergeImport(project, draft, Array.isArray(b.selected) ? b.selected : null);
        const saved = updateProject(id, { idea: project.idea, genre: project.genre, settings: project.settings, outline: project.outline, style: project.style, state: project.state });
        return json(res, 200, { project: saved, report });
      }
      if (action === 'chapters' && req.method === 'PUT') {
        if (!loadProject(id)) return json(res, 404, { error: '不存在' });
        const b = await readBody(req); if (!Number.isInteger(b.num) || b.num < 1) return json(res, 400, { error: '章节号必须是正整数' });
        upsertChapter(id, b.num, b); return json(res, 200, loadProject(id));
      }
      if (action === 'check' && req.method === 'POST') {
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        const b = await readBody(req);
        return json(res, 200, checkProject(project, b.num ? Number(b.num) : null));
      }
      if (action.startsWith('gen/') && req.method === 'POST') {
        const kind = action.slice(4);
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        const b = await readBody(req);
        const ac = new AbortController(); req.on('close', () => { if (!res.writableEnded) ac.abort(); });
        if (kind === 'plans_batch') {
          const empty = project.chapters.filter(c => planText(c.plan).replace(/\s/g,'').length < PLAN_MIN_CHARS && !(c.content||'').trim());
          const done = [];
          for (const c of empty.slice(0, Number(b.limit) || 30)) {
            const full = await GEN.chapterPlan(loadProject(id), c.num, ac.signal);
            const plan = parseJsonLoose(full);
            upsertChapter(id, c.num, { plan, title: plan.title || c.title, status: 'planned' });
            done.push(c.num);
          }
          return json(res, 200, { ok: true, filled: done, project: loadProject(id) });
        }
        if (kind === 'chapter' && !b.force) {
          const ch = project.chapters.find(c => c.num === Number(b.num));
          if (ch && planText(ch.plan).replace(/\s/g,'').length < PLAN_MIN_CHARS)
            return json(res, 400, { error: `第${ch.num}章细纲不足${PLAN_MIN_CHARS}字，已拦截生成正文。请先补细纲，或在大纲关一键批量生成细纲草稿。` });
        }
        if (kind === 'rewrite_paragraphs') {
          const num = Number(b.num);
          const ch = project.chapters.find(c => c.num === num);
          if (!ch) return json(res, 400, { error: '章节不存在' });
          const report = checkProject(project, num);
          const problems = report.issues.filter(i => i.paragraph && (i.level==='error'||i.level==='warn'));
          if (!problems.length) return json(res, 200, { ok:true, message:'无定位到段落的问题，无需重写', check:report });
          const paras = (ch.content||'').split(/\n+/);
          const style = project.style || {};
          for (const prob of [...new Map(problems.map(p=>[p.paragraph,p])).values()]) {
            const idx = prob.paragraph - 1;
            // 段落序号按非空段计，映射回原文行
            const nonEmpty = paras.map((t,i)=>[t,i]).filter(([t])=>t.trim().length>=12);
            const target = nonEmpty[idx]; if (!target) continue;
            const usr = `重写下面这段小说正文，解决检查问题：${prob.msg}。建议：${prob.suggest||'换句式与细节'}。保持情节信息与人物不变，不出现禁用句式：${bannedList(project).join('、')}。只输出重写后的段落。\n\n原段落：${target[0]}`;
            const out = await chatStream({ kind:'chapter', messages:[{role:'system',content:renderPrompt('chapter_system',{genre:project.genre,style_features:style.features||'',style_authors:style.authors||''})},{role:'user',content:usr}], onDelta:()=>{}, signal:ac.signal });
            paras[target[1]] = out.trim();
          }
          upsertChapter(id, num, { content: paras.join('\n\n'), status:'draft' });
          const pr = loadProject(id); pr.check = checkProject(pr, num);
          return json(res, 200, pr);
        }
        if (kind === 'chapter_batch') {
          const start = Number(b.start) || Number(b.num) || 1;
          const count = Math.min(20, Math.max(1, Number(b.count) || 10));
          sendSse('start', { projectId: id, kind, num: start });
          let pr; try { pr = await GEN.chapterBatch(id, start, count, ac.signal); } catch(e){ if(/细纲不足|章节不存在/.test(e.message)) return json(res,400,{error:e.message}); throw e; }
          sendSse('done', { kind, num: start });
          return json(res, 200, pr);
        }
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
        if (kind === 'setting') { const s = parseJsonLoose(full); if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('设定集生成结果不是对象，请重试'); updateProject(id, { settings: s, status: 'setting' }); sendSse('done', { kind }); return json(res, 200, { ok: true, settings: s }); }
        if (kind === 'setting_item') { if (!['world','factions','powerSystem','mainConflict','pacing','theme','taboos','ending','notes','ledger','bannedPhrases','characters'].includes(b.key)) return json(res, 400, { error: '未知设定项' }); const s = { ...project.settings, [b.key]: parseJsonLoose(full, true) }; updateProject(id, { settings: s }); sendSse('done', { kind }); return json(res, 200, { ok: true, settings: s }); }
        if (kind === 'outline') { const o = parseJsonLoose(full); if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('大纲生成结果不是对象，请重试'); applyOutline(id, o); sendSse('done', { kind }); return json(res, 200, { ok: true }); }
        if (kind === 'chapter_plan') { const plan = parseJsonLoose(full); if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('细纲生成结果不是对象，请重试'); upsertChapter(id, Number(b.num), { plan, title: plan.title || '', status: 'planned' }); updateProject(id, { status: 'chapter' }); sendSse('done', { kind, num: b.num }); return json(res, 200, loadProject(id)); }
        if (kind === 'chapter') {
          const content = (b.mode === 'append' && (project.chapters.find(c => c.num === Number(b.num))?.content || '').trim())
            ? project.chapters.find(c => c.num === Number(b.num)).content.replace(/\s+$/, '') + '\n\n' + full.trim()
            : full;
          upsertChapter(id, Number(b.num), { content, status: 'draft' });
          updateProject(id, { status: 'chapter' });
          sendSse('done', { kind, num: b.num });
          const pr = loadProject(id); pr.check = checkProject(pr, Number(b.num));
          return json(res, 200, pr);
        }
      }
      if (action === 'confirm' && req.method === 'POST') {
        const b = await readBody(req); const num = Number(b.num);
        const ch = project_chapter(id, num); if (!ch) return json(res, 400, { error: '章节不存在' });
        upsertChapter(id, num, { status: 'confirmed' });
        const project = loadProject(id);
        // 确认后自动更新状态（失败不阻塞确认，可手动重试）
        let stateUpdated = true, stateError = '';
        try { const st = await GEN.updateState(project, num, ch.content, null); updateProject(id, { state: st, status: 'chapter' }); } catch (e) { stateUpdated = false; stateError = e.message; sendSse('warn', { message: '状态更新失败：' + e.message }); }
        const pr = loadProject(id); pr.stateUpdated = stateUpdated; pr.stateError = stateError;
        return json(res, 200, pr);
      }
      if (action === 'export-all' && req.method === 'GET') {
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(project.title + '.txt')}` });
        return res.end(buildExportAll(project));
      }
      if (action === 'export' && req.method === 'GET') {
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        const written = project.chapters.filter(c => (c.content || '').trim()); const parts = [project.title, '', ...(written.length ? written.map(c => `第${c.num}章 ${c.title}\n\n${c.content.trim()}\n`) : ['（暂无正文）'])];
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(project.title + '.txt')}` });
        return res.end(parts.join('\n\n'));
      }
    }
    // 静态文件
    let file = p === '/' ? '/index.html' : p;
    const fp = path.normalize(path.join(ROOT, 'public', file));
    if (fp !== path.join(ROOT, 'public') && !fp.startsWith(path.join(ROOT, 'public') + path.sep)) return json(res, 403, { error: '禁止访问' });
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
