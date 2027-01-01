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

// 子账号隔离：projects.owner，旧作品归主账号 wanfeng
try { db.exec("ALTER TABLE projects ADD COLUMN owner TEXT NOT NULL DEFAULT 'wanfeng'"); } catch {}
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
    id: p.id, owner: p.owner || 'wanfeng', title: p.title, idea: p.idea, genre: p.genre, target_words: p.target_words,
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

function formatValue(v, indent = '', depth = 0) {
  if (depth > 20) return '';
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'string') return v;
  if (typeof v !== 'object') return String(v);
  if (Array.isArray(v)) {
    return v.map(item => {
      if (item && typeof item === 'object') {
        const lines = Object.entries(item).filter(([, val]) => val !== '' && val !== null && val !== undefined)
          .map(([k, val]) => `${indent}- ${k}：${formatValue(val, indent + '  ', depth + 1)}`);
        return lines.join('\n');
      }
      return `${indent}- ${item}`;
    }).filter(Boolean).join('\n');
  }
  return Object.entries(v).filter(([, val]) => val !== '' && val !== null && val !== undefined && !(Array.isArray(val) && !val.length) && !(typeof val === 'object' && !Array.isArray(val) && !Object.keys(val).length))
    .map(([k, val]) => {
      const text = formatValue(val, indent + '  ', depth + 1);
      return text.includes('\n') ? `${indent}【${k}】\n${text}` : `${indent}${k}：${text}`;
    }).join('\n\n');
}
function buildExportAll(project) {
  const parts = [project.title];
  if (project.genre) parts.push(`题材：${project.genre}`);
  if (project.idea) parts.push(`【创意 / 梗概】\n${project.idea}`);
  const settings = formatValue({ ...(project.settings || {}), map: undefined, relations: undefined });
  const _mt = mapText(project); if (_mt) parts.push(`【地图：地点·距离·交通·耗时】\n${_mt}`);
  const _rt2 = relationsText(project); if (_rt2) parts.push(`【人物关系导图】\n${_rt2}`);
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


// ---------- 地图：地点节点 / 距离 / 交通方式 / 耗时 / 年代可用性 ----------
// 晚风定：先根据梗概创作地图，有了地图创作时不出现时间错位，距离多远用什么交通工具清晰明了。
const KNOWN_PLACES=[
 ['资阳乡下',['资阳乡下','陈家老宅','乡下老家','老家乡下'],30.05,104.72,'老家'],
 ['镇上',['镇上','赶集的镇','集镇'],null,null,'集镇'],
 ['资阳城区',['资阳城区','资阳市区','资阳近郊'],30.12,104.63,'定居地'],
 ['资阳',['资阳'],30.12,104.63,'城市'],['成都',['成都'],30.57,104.07,'城市'],
 ['哈尔滨',['哈尔滨工业大学','哈工大','哈尔滨'],45.76,126.65,'求学地'],
 ['上海',['上海'],31.23,121.47,'城市'],['北京',['北京'],39.90,116.40,'城市'],
 ['重庆',['重庆'],29.56,106.55,'城市'],['广州',['广州'],23.13,113.26,'城市'],
 ['深圳',['深圳'],22.55,114.06,'城市'],['杭州',['杭州'],30.27,120.15,'城市'],
 ['南京',['南京'],32.06,118.80,'城市'],['武汉',['武汉'],30.59,114.31,'城市'],
 ['西安',['西安'],34.34,108.94,'城市'],['长沙',['长沙'],28.23,112.94,'城市'],
 ['昆明',['昆明'],25.04,102.71,'城市'],['贵阳',['贵阳'],26.65,106.63,'城市'],
 ['沈阳',['沈阳'],41.81,123.43,'城市'],['长春',['长春'],43.89,125.32,'城市'],
 ['大连',['大连'],38.91,121.61,'城市'],['天津',['天津'],39.34,117.36,'城市'],
 ['济南',['济南'],36.65,117.12,'城市'],['青岛',['青岛'],36.07,120.38,'城市'],
 ['郑州',['郑州'],34.75,113.63,'城市'],['合肥',['合肥'],31.86,117.28,'城市'],
 ['福州',['福州'],26.08,119.30,'城市'],['厦门',['厦门'],24.48,118.09,'城市'],
 ['南昌',['南昌'],28.68,115.86,'城市'],['太原',['太原'],37.87,112.55,'城市'],
 ['石家庄',['石家庄'],38.04,114.51,'城市'],['兰州',['兰州'],36.06,103.83,'城市'],
 ['乌鲁木齐',['乌鲁木齐'],43.83,87.62,'城市'],['拉萨',['拉萨'],29.65,91.10,'城市'],
 ['海口',['海口'],20.04,110.32,'城市'],['三亚',['三亚'],18.25,109.51,'城市'],
 ['南宁',['南宁'],22.82,108.37,'城市'],['绵阳',['绵阳'],31.47,104.68,'城市'],
 ['乐山',['乐山'],29.55,103.77,'城市'],['宜宾',['宜宾'],28.75,104.64,'城市'],
 ['泸州',['泸州'],28.87,105.44,'城市'],['南充',['南充'],30.84,106.11,'城市'],
 ['达州',['达州'],31.21,107.47,'城市'],['眉山',['眉山'],30.08,103.85,'城市'],
 ['内江',['内江'],29.58,105.06,'城市'],['自贡',['自贡'],29.34,104.78,'城市'],
 ['遂宁',['遂宁'],30.53,105.59,'城市'],['广安',['广安'],30.46,106.63,'城市'],
 ['巴中',['巴中'],31.87,106.75,'城市'],['雅安',['雅安'],29.98,103.01,'城市'],
];
const MANUAL_ROUTES={ '资阳乡下|镇上':8,'资阳乡下|资阳城区':25,'镇上|资阳城区':18,'资阳乡下|成都':95,'资阳城区|成都':90,'资阳|成都':90,'资阳乡下|资阳':25 };
const routeKey=(a,b)=>[a,b].sort().join('|');
const manualKm=(a,b)=>MANUAL_ROUTES[a+'|'+b]||MANUAL_ROUTES[b+'|'+a]||null;
function haversineKm(a,b){ if(!a||!b||a.lat==null||b.lat==null) return null; const R=6371,d=x=>x*Math.PI/180; const h=Math.sin(d(b.lat-a.lat)/2)**2+Math.cos(d(a.lat))*Math.cos(d(b.lat))*Math.sin(d(b.lng-a.lng)/2)**2; return 2*R*Math.asin(Math.sqrt(h)); }
function transportOptions(km){
  if(!km||km<=0) return [];
  const opts=[]; const add=(mode,hours,era)=>opts.push({mode,hours:Math.round(hours*10)/10,era});
  if(km<=15) add('步行',km/5,'一直可用');
  if(km<=40) add('自行车',km/15,'一直可用（乡下常用）');
  if(km>=3&&km<=700) add('大巴',km/45+0.5,'1990年代后乡镇班车逐步普及，班次看年代');
  if(km>=5&&km<=900) add('开车/打车',km/70+0.3,'2000年后私家车普及；此前多靠班车/借车');
  if(km>=80) add('绿皮火车',km/70+1,'一直可用，慢，需到火车站');
  if(km>=150) add('动车/高铁',km/220+1,'约2010年后逐步开通（看具体线路年份），此前没有');
  if(km>=600) add('飞机',km/750+3.5,'2000年后普及；含去机场、安检、落地进城的门到门时间');
  return opts;
}
function makeRoute(from,to,km,note){
  const options=transportOptions(km);
  let primary=options[0];
  if(km>500) primary=options.find(o=>o.mode==='飞机')||options[options.length-1];
  else if(km>150) primary=options.find(o=>o.mode==='动车/高铁')||options[options.length-1];
  else if(km>15) primary=options.find(o=>o.mode==='大巴')||options[0];
  else if(km>3) primary=options.find(o=>o.mode==='自行车')||options[0];
  return {from,to,distanceKm:km?Math.round(km):null,transport:primary?primary.mode:'',hours:primary?primary.hours:null,
    era:options.map(o=>`${o.mode}：${o.era}`).join('；'),options,note:note||''};
}
function normalizeMap(raw){
  if(!raw||typeof raw!=='object') return {places:[],routes:[],note:''};
  const places=[]; const seen=new Set();
  for(const x of (Array.isArray(raw.places)?raw.places:[])){
    const name=String(typeof x==='string'?x:x?.name||'').trim(); if(!name||seen.has(name)) continue; seen.add(name);
    const known=KNOWN_PLACES.find(k=>k[0]===name);
    places.push({name,aliases:Array.isArray(x?.aliases)?x.aliases.map(String).filter(Boolean):(known?known[1]:[name]),
      type:String(x?.type||known?.[4]||''),note:String(x?.note||''),lat:x?.lat??known?.[2]??null,lng:x?.lng??known?.[3]??null});
  }
  const byName=new Map(places.map(p=>[p.name,p]));
  const routes=[]; const rseen=new Set();
  for(const x of (Array.isArray(raw.routes)?raw.routes:[])){
    const from=String(x?.from||'').trim(),to=String(x?.to||'').trim(); if(!from||!to||from===to) continue;
    const key=routeKey(from,to); if(rseen.has(key)) continue; rseen.add(key);
    for(const n of [from,to]) if(!byName.has(n)){ const known=KNOWN_PLACES.find(k=>k[0]===n); const pl={name:n,aliases:known?known[1]:[n],type:known?known[4]:'',note:'',lat:known?known[2]:null,lng:known?known[3]:null}; places.push(pl); byName.set(n,pl); }
    let km=Number(x.distanceKm||x.distance||x.km)||manualKm(from,to)||null;
    if(!km){ const h=haversineKm(byName.get(from),byName.get(to)); if(h) km=Math.max(5,Math.round(h*1.25/10)*10); }
    const base=makeRoute(from,to,km,String(x.note||''));
    // 用户手改的交通/耗时优先保留，options 按距离重算供参考
    if(x.transport) base.transport=String(x.transport);
    if(Number(x.hours)>0) base.hours=Number(x.hours);
    if(x.era) base.era=String(x.era);
    routes.push(base);
  }
  return {places,routes,note:String(raw.note||''),generatedAt:raw.generatedAt||''};
}
function buildMapFromText(text,existing){
  const raw=String(text||'');
  const found=[];
  for(const [name,aliases,lat,lng,type] of KNOWN_PLACES){
    let idx=-1,hit='';
    for(const a of aliases){ const i=raw.indexOf(a); if(i>=0&&(idx<0||i<idx)){idx=i;hit=a;} }
    if(idx>=0){
      const ctx=raw.slice(Math.max(0,idx-12),idx+hit.length+12);
      const count=aliases.reduce((n,a)=>n+(raw.split(a).length-1),0);
      const incidental=aliases.every(a=>{let i=raw.indexOf(a),all=true,any=false;while(i>=0){any=true;if(!/奥运|三台|云台观|新闻|听说/.test(raw.slice(Math.max(0,i-12),i+a.length+12)))all=false;i=raw.indexOf(a,i+a.length);}return !any||all;});
      if(incidental && /奥运|三台|云台观/.test(ctx)) continue;
      found.push({name,aliases,type,note:'',lat,lng,_idx:idx});
    }
  }
  // 资阳乡下/资阳城区已在时，裸「资阳」多半指同一带，不重复建节点（除非只出现资阳）
  let places=found.filter(p=>!(p.name==='资阳'&&found.some(x=>x.name==='资阳乡下'||x.name==='资阳城区')));
  // 梗概里明说的本地地点（老家/镇上/学校等）补节点
  if(/赶集/.test(raw)&&!places.some(p=>p.name==='镇上')) places.push({name:'镇上',aliases:['镇上','赶集的镇'],type:'集镇',note:'赶集去处',lat:null,lng:null,_idx:raw.indexOf('赶集')});
  places.sort((a,b)=>a._idx-b._idx);
  const routes=[]; const addRoute=(a,b,note)=>{
    if(!a||!b||a.name===b.name||routes.some(r=>routeKey(r.from,r.to)===routeKey(a.name,b.name))) return;
    let km=manualKm(a.name,b.name)||null;
    if(!km){ const h=haversineKm(a,b); if(h) km=Math.max(5,Math.round(h*1.25/10)*10); }
    if(km) routes.push(makeRoute(a.name,b.name,km,note||'距离为约数，可手改'));
  };
  // 本地链：乡下—镇上—城区—省会，逐段连
  const localOrder=['资阳乡下','镇上','资阳城区','资阳','成都'];
  const locals=localOrder.map(n=>places.find(p=>p.name===n)).filter(Boolean);
  for(let i=0;i<locals.length;i++) for(let j=i+1;j<locals.length;j++) addRoute(locals[i],locals[j]);
  // 人生轨迹大地点两两连（回乡/探亲/聚会都要算行程）；地点太多时只连相邻与首个
  const majors=places.filter(p=>p.lat!=null);
  if(majors.length<=8){ for(let i=0;i<majors.length;i++) for(let j=i+1;j<majors.length;j++) addRoute(majors[i],majors[j]); }
  else { for(let i=1;i<majors.length;i++){ addRoute(majors[i-1],majors[i]); addRoute(majors[0],majors[i]); } }
  let map=normalizeMap({places:places.map(({_idx,...p})=>p),routes,note:'根据梗概/设定自动生成：距离为约数（直线×1.25估算路程），耗时含进站/安检等门到门时间，可手改。',generatedAt:new Date().toISOString()});
  if(existing&&(existing.places?.length||existing.routes?.length)){
    // 已有手改地图不覆盖，只补新地点/新路线
    const old=normalizeMap(existing);
    const names=new Set(old.places.map(p=>p.name));
    for(const p of map.places) if(!names.has(p.name)) old.places.push(p);
    const keys=new Set(old.routes.map(r=>routeKey(r.from,r.to)));
    for(const r of map.routes) if(!keys.has(routeKey(r.from,r.to))) old.routes.push(r);
    map=old;
  }
  return map;
}
function projectMap(project){ return normalizeMap(project.settings?.map); }
function mapText(project,relevantText){
  const map=projectMap(project); if(!map.places.length) return '';
  const rel=String(relevantText||'');
  let routes=map.routes;
  if(rel){ const hit=routes.filter(r=>rel.includes(r.from)||rel.includes(r.to)||map.places.some(p=>(p.name===r.from||p.name===r.to)&&(p.aliases||[]).some(a=>rel.includes(a)))); if(hit.length) routes=hit; }
  const lines=[`地点：${map.places.map(p=>p.name+(p.type?'（'+p.type+'）':'')).join('、')}`];
  for(const r of routes.slice(0,20)){
    const opts=(r.options||[]).map(o=>`${o.mode}约${o.hours}小时`).join('，');
    lines.push(`- ${r.from} ↔ ${r.to}：约${r.distanceKm||'?'}公里；常用${r.transport||'—'}约${r.hours||'?'}小时${opts?'（'+opts+'）':''}${r.era?'；年代：'+r.era:''}`);
  }
  if(map.note) lines.push(map.note);
  return lines.join('\n');
}
function routeLookup(map,from,to){
  if(from===to) return {distanceKm:0,minHours:0,primaryHours:0,options:[]};
  // Dijkstra：最快耗时（options 里最快）与常用耗时两套
  const adj=new Map();
  const link=(a,b,r)=>{ if(!adj.has(a)) adj.set(a,[]); adj.get(a).push({to:b,r}); };
  for(const r of map.routes){ link(r.from,r.to,r); link(r.to,r.from,r); }
  const solve=costFn=>{
    const dist=new Map([[from,0]]),prev=new Map(),done=new Set();
    for(;;){ let cur=null,best=Infinity; for(const [n,d] of dist) if(!done.has(n)&&d<best){best=d;cur=n;}
      if(cur===null||cur===to) break; done.add(cur);
      for(const e of (adj.get(cur)||[])){ const nd=best+costFn(e.r); if(nd<(dist.get(e.to)??Infinity)){dist.set(e.to,nd);prev.set(e.to,cur);} } }
    return dist.has(to)?dist.get(to):null;
  };
  const minHours=solve(r=>Math.min(...(r.options?.length?r.options.map(o=>o.hours):[r.hours||999])));
  const primaryHours=solve(r=>r.hours||999);
  const direct=map.routes.find(r=>routeKey(r.from,r.to)===routeKey(from,to));
  return {distanceKm:direct?.distanceKm||null,minHours,primaryHours,options:direct?.options||[],direct};
}


// ---------- 人物关系导图：节点 / 关系 / 联系频率 / 通讯年代 ----------
// 晚风定：整本书人物关系提前做好导图，方便写作查询；生成时注入防脱节防断档。
function normalizeRelations(raw){
  if(!raw||typeof raw!=='object') return {nodes:[],edges:[],note:''};
  const nodes=[]; const seen=new Set();
  for(const x of (Array.isArray(raw.nodes)?raw.nodes:[])){
    const name=String(typeof x==='string'?x:x?.name||'').trim(); if(!name||seen.has(name)) continue; seen.add(name);
    nodes.push({name,role:String(x?.role||''),group:String(x?.group||''),note:String(x?.note||'')});
  }
  const edges=[]; const eseen=new Set();
  for(const x of (Array.isArray(raw.edges)?raw.edges:[])){
    const from=String(x?.from||'').trim(),to=String(x?.to||'').trim(); if(!from||!to||from===to) continue;
    const label=String(x?.label||x?.type||'相识').trim();
    const key=[from,to].sort().join('|')+'|'+label; if(eseen.has(key)) continue; eseen.add(key);
    for(const n of [from,to]) if(!seen.has(n)){ seen.add(n); nodes.push({name:n,role:'',group:'',note:''}); }
    edges.push({from,to,type:String(x?.type||''),label,contact:String(x?.contact||''),era:String(x?.era||''),note:String(x?.note||'')});
  }
  return {nodes,edges,note:String(raw.note||''),generatedAt:raw.generatedAt||''};
}
const COMM_ERA='通讯年代：1990年代乡下靠赶集带话/写信/村里座机；2000年前后短信与QQ逐步普及；2010年后智能手机、微信、视频通话才日常化。此前不许微信视频说见就见。';
function buildRelationsFromText(text,characters,existing){
  const raw=String(text||'');
  const chars=(characters||[]).filter(c=>c.name&&c.name.length<=8&&!/不能|人物网|断线/.test(c.name));
  const hero=(chars.find(c=>/主角/.test(c.role||''))||chars[0])?.name||'主角';
  const nodes=new Map(),edges=[];
  const addNode=(name,role,group,note)=>{ if(name&&!nodes.has(name)) nodes.set(name,{name,role:role||'',group:group||'',note:note||''}); };
  const addEdge=(from,to,type,label,contact,note)=>{
    if(!from||!to||from===to) return; addNode(from); addNode(to);
    if(edges.some(e=>[e.from,e.to].sort().join('|')===[from,to].sort().join('|')&&e.label===label)) return;
    edges.push({from,to,type,label,contact:contact||'',era:COMM_ERA,note:note||''});
  };
  for(const c of chars){
    const group=/群像|同学/.test(c.name+c.role)?'同学朋友':/父母|家人/.test(c.name+c.role)?'家人':/邻居|乡邻|同事/.test(c.name+c.role)?'邻里同事':'主要人物';
    addNode(c.name,c.role||'',group,String(c.personality||'').replace(/\s+/g,' ').slice(0,80));
  }
  // 亲属具名：大伯陈建军 / 堂兄陈峰（大两岁）照顾他 / 姑姑陈建英嫁成都 等
  const kinDefs=[
    ['爷爷','祖辈','同住/常来往，红白喜事一大家子'],['奶奶','祖辈','同住/常来往，红白喜事一大家子'],
    ['父亲','父子','同住，挫折时一顿饭一句话托底'],['母亲','母子','同住，日常照应'],
    ['大伯','伯侄','同村镇常来往，过年祭祖聚齐'],['二伯','伯侄','邻村常来往，过年祭祖聚齐'],
    ['姑姑','姑侄','嫁外地，节假日回乡/电话联系'],['堂姐','堂姐弟','儿时常聚，长大后节假日与群聊联系'],
    ['堂兄','堂兄弟','大的照顾小的：儿时常聚，长大后节假日聚会、电话群聊不断'],
    ['堂弟','堂兄弟','小的羡慕大的：儿时常聚，长大后节假日聚会、电话群聊不断'],
    ['堂妹','堂兄妹','儿时常聚，长大后节假日与群聊联系'],
    ['哥哥','兄弟','常来往'],['姐姐','姐弟','常来往'],['弟弟','兄弟','常来往'],['妹妹','兄妹','常来往'],
  ];
  for(const [kin,label,contact] of kinDefs){
    const re=new RegExp(kin+'([\\u4e00-\\u9fa5]{2,3})(?=[（(，,、。；;\\s]|$|嫁|在|是|修|种|守|照顾|羡慕|结婚|大|小)','g');
    let m,found=false;
    while((m=re.exec(raw))){ let name=m[1].replace(/(长大|结婚|照顾|羡慕)$/,''); if(name.length===3) name=name.replace(/长$/,''); if(name.length<2||/那个|年代|时候|家里|这边|那边|写契|后来|照顾|羡慕|结婚|生子|长大|奶奶|爷爷/.test(name)) continue; if(!/^[陈王李刘张杨黄周吴徐孙胡朱高林何郭马罗梁宋郑谢韩唐冯于董萧程曹袁邓许傅沈曾彭吕苏卢蒋蔡贾丁魏薛叶阎余潘杜戴夏钟汪田任姜范方石姚谭廖邹熊金陆郝孔白崔康毛邱秦江史顾侯邵孟龙万段雷钱汤尹黎易常武莫贺赖龚文]/.test(name)) continue;
      addNode(name,kin,'家人',''); addEdge(hero,name,'亲属',label,contact,kin==='堂兄'?'大堂哥照顾陈闲':kin==='堂弟'?'小堂弟羡慕陈闲':''); found=true; }
    if(!found && raw.includes(kin) && ['爷爷','奶奶','父亲','母亲'].includes(kin)){
      addNode(kin,kin,'家人',''); addEdge(hero,kin,'亲属',label,contact,'');
    }
  }
  // 父母之间、爷爷奶奶之间
  const byRole=r=>[...nodes.values()].find(n=>n.role===r)?.name;
  if(byRole('父亲')&&byRole('母亲')) addEdge(byRole('父亲'),byRole('母亲'),'亲属','夫妻','同住','');
  if(byRole('爷爷')&&byRole('奶奶')) addEdge(byRole('爷爷'),byRole('奶奶'),'亲属','夫妻','同住','');
  for(const kin of ['大伯','二伯','姑姑','父亲']) if(byRole(kin)&&byRole('爷爷')) addEdge(byRole('爷爷'),byRole(kin),'亲属','父子/父女','过年祭祖聚齐','爷爷奶奶四个孩子');
  // 猫/重要伙伴
  for(const c of chars) if(c.name!==hero && /猫|娘娘|伙伴/.test(c.name+c.role))
    addEdge(hero,c.name,'相伴','一人一猫相伴（聘猫进门，是家人不是宠物）','天天相伴，来去无踪大家装不知道','只认主角正餐');
  // 群像圈子：同学/玩伴/邻里，乡村互相听说
  const circleDefs=[
    [/大学同学/,'大学同学（群像）','同学','大学同学','毕业散各地，群聊不断，聚会婚礼路过蹭饭；异地靠电话微信（按年代）'],
    [/初高中同学|童年玩伴|华侨/,'初高中同学与童年玩伴（群像）','玩伴','儿时玩伴','儿时天天见；长大后有人出国，靠书信/电话/微信（按年代），回乡探亲聚'],
    [/乡邻|邻居/,'乡邻（群像）','邻里','乡邻','乡村互相听说：赶集、红白喜事、家长里短，村里事瞒不住'],
    [/同事/,'同事与邻居（群像）','邻里同事','同事邻居','日常照面，蹭饭帮忙'],
  ];
  for(const [re,name,type,label,contact] of circleDefs) if(re.test(raw)){ addNode(name,type,type==='同学'?'同学朋友':'邻里玩伴',''); addEdge(hero,name,type,label,contact,''); }
  // 人物卡 relations 文本里提到的其他人物
  for(const c of chars){
    const rel=String(c.relations||''); if(rel.startsWith(AUTO)||/互为家人|互为家人\/朋友/.test(rel)) continue;
    for(const o of chars) if(o.name!==c.name&&rel.includes(o.name)&&!edges.some(e=>[e.from,e.to].sort().join('|')===[c.name,o.name].sort().join('|')))
      addEdge(c.name,o.name,'相识','人物卡关系',/家人|父母/.test(rel)?'常来往':'按年代电话/见面联系',rel.replace(/\s+/g,' ').slice(0,60));
    if(c.name!==hero&&!edges.some(e=>e.from===c.name||e.to===c.name))
      addEdge(hero,c.name,'相识',c.role||'相识','保持联系，不许突然消失或变陌生人','');
  }
  let graph=normalizeRelations({nodes:[...nodes.values()],edges,note:'根据梗概/人物卡自动生成，可手改。乡村关系讲究互相听说；儿时玩伴与亲属长大后靠节假日聚会和通讯工具（按年代）保持联系，不许写成失联陌生人。'+COMM_ERA,generatedAt:new Date().toISOString()});
  if(existing&&(existing.nodes?.length||existing.edges?.length)){
    const old=normalizeRelations(existing);
    const names=new Set(old.nodes.map(n=>n.name));
    for(const n of graph.nodes) if(!names.has(n.name)) old.nodes.push(n);
    const keys=new Set(old.edges.map(e=>[e.from,e.to].sort().join('|')+'|'+e.label));
    for(const e of graph.edges) if(!keys.has([e.from,e.to].sort().join('|')+'|'+e.label)) old.edges.push(e);
    graph=old;
  }
  return graph;
}
function projectRelations(project){ return normalizeRelations(project.settings?.relations); }
function relationsText(project,relevantText){
  const g=projectRelations(project); if(!g.nodes.length) return '';
  const rel=String(relevantText||'');
  let edges=g.edges;
  if(rel){ const hit=edges.filter(e=>rel.includes(e.from)||rel.includes(e.to)); if(hit.length) edges=hit; }
  const lines=[`人物：${g.nodes.map(n=>n.name+(n.role?'（'+n.role+'）':'')).join('、')}`];
  for(const e of edges.slice(0,24)) lines.push(`- ${e.from} ↔ ${e.to}：${e.label}${e.contact?'；联系：'+e.contact:''}${e.note?'；'+e.note:''}`);
  lines.push(COMM_ERA);
  return lines.join('\n');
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
  push('民俗规矩与常识禁忌', s.folkRules);
  const _mapTxt=mapText(project); if(_mapTxt) push('地图（地点·距离·交通·耗时，行程按此算）', _mapTxt);
  const _relTxt=relationsText(project); if(_relTxt) push('人物关系导图（亲属/玩伴/同学/邻里，联系频率与通讯年代）', _relTxt);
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
  // 亲属/玩伴关系断档：关系近的人太久没实景也没联系交代
  const _g=projectRelations(project);
  if(_g.edges.length&&maxWritten>=50){
    const heroName=(project.settings?.characters||[])[0]?.name;
    for(const e of _g.edges.filter(e=>/亲属|玩伴|相伴/.test(e.type)&&(!heroName||e.from===heroName||e.to===heroName))){
      const other=e.from===heroName?e.to:e.from;
      const st=charStats(project).find(x=>x.name===other);
      if(st&&st.lastScene&&maxWritten-st.lastScene>=50)
        add('warn','人物关系',`关系断档：「${other}」是${e.label}，已${maxWritten-st.lastScene}章没实景出场（最后第${st.lastScene}章），亲属/儿时玩伴不该突然消失`,null,'安排聚会/电话/乡村互相听说一句带过，联系频率对齐关系导图');
    }
  }
  // 伏笔超期
  for (const f of (project.state?.foreshadows||[])){
    const due=Number(f.planChapter||f.resolveChapter);
    if(due && !f.resolved && maxWritten>due)
      add('warn','伏笔',`伏笔「${f.desc}」计划第${due}章回收，现已写到第${maxWritten}章未回收`);
    if(!due && f.desc) add('info','伏笔',`伏笔「${f.desc}」未填计划回收章`);
  }
  for (const ch of targets) if((ch.content||'').trim()) issues.push(...postCheck(project, ch.num));
  // 同类提示合并计数，不逐章刷屏：同级别同类型同模板只留一条，注明涉及章节
  const merged=[]; const seenIssue=new Map();
  for(const it of issues){
    const key=it.level+'|'+it.type+'|'+String(it.msg).replace(/第\d+章/g,'第N章').replace(/第\d+段/g,'第N段').replace(/×\d+/g,'×N').replace(/\d+%/g,'N%').replace(/重叠\d+/g,'重叠N');
    const prevIt=seenIssue.get(key);
    if(prevIt){ (prevIt.chapters ||= [prevIt.chapter].filter(Boolean)); if(it.chapter && !prevIt.chapters.includes(it.chapter)) prevIt.chapters.push(it.chapter); prevIt.count=(prevIt.count||1)+1; }
    else { seenIssue.set(key,it); merged.push(it); }
  }
  for(const it of merged) if(it.count>1) it.msg+=`（共${it.count}处${it.chapters?.length?'，第'+it.chapters.join('、')+'章':''}）`;
  issues.length=0; issues.push(...merged);
  const summary={error:issues.filter(i=>i.level==='error').length,warn:issues.filter(i=>i.level==='warn').length,info:issues.filter(i=>i.level==='info').length};
  summary.verdict = summary.error? '不通过' : summary.warn? '警告' : '通过';
  return {issues, summary, charStats:charStats(project), maxWritten};
}


// ---------- 生成后检查扩充：时间顺序/在场人物/代词指代/生活常识/语言AI味 ----------
// 经验来源：三花300章审计（时间329/在场260/代词91/常识242）+语言通俗化2645处+聘猫民俗。
// 规则检测只抓高置信度问题，同类合并、每章每类封顶，日常文不刷屏。
const ARCHAIC_WORDS = ['时辰','半晌','须臾','少顷','顷刻','拂晓','旋即','良久','何故','衣衫','行囊','盘缠','暮色四合','夜幕降临'];
const WRITTEN_WORDS = ['仿佛','宛如','不禁','不由得','心中涌起','心头涌起','岁月静好','时光荏苒','缓缓地','轻轻地','静静地','深深地','这就是生活','生活就是这样','原来幸福','时光温柔'];
function charGender(c){
  const t=[c.name,c.role,c.personality,c.relations].filter(Boolean).join(' ');
  if(/奶奶|妈妈|母亲|姐姐|妹妹|娘娘|女主|女孩|姑娘|婆婆|阿姨|她/.test(t)) return 'f';
  if(/爷爷|爸爸|父亲|哥哥|弟弟|男主|男孩|小子|叔叔|伯伯/.test(t)) return 'm';
  return '';
}
function isAnimalChar(c){
  const t=[c.name,c.role,c.personality].filter(Boolean).join(' ');
  return /猫|狗|兔|鸟|动物|宠物/.test(t) && !/猫儿庙婆婆|养猫人/.test(t);
}

// —— 行程时间错位：按地图距离/交通耗时核对同章跨地点（上午乡下中午哈尔滨=瞬移） ——
const TIME_MARKS=[['凌晨',3],['清晨',6],['一早',7],['早上',8],['上午',10],['中午',12],['午后',14],['下午',15],['傍晚',18],['黄昏',18],['晚上',20],['夜里',23],['深夜',24]];
const CN_NUM={一:1,两:2,二:2,三:3,四:4,五:5,六:6,七:7,八:8,九:9,十:10,半:0.5};
function travelCheck(project,ch,paras,add){
  const map=projectMap(project); if(map.places.length<2) return;
  const content=ch.content||'';
  const planYear=Number((String(ch.plan?.storyTime||'').match(/(19|20)\d{2}/)||[])[0])||Number((content.match(/(19|20)\d{2}年/)||[])[0]?.slice(0,4))||null;
  // 年代交通可用性
  if(planYear){
    const eraRules=[[/(高铁)/,2010,'高铁约2010年后才逐步开通'],[/(动车)/,2007,'动车2007年后才有'],[/(网约车|滴滴打车)/,2013,'网约车2013年后才普及'],[/(共享单车)/,2016,'共享单车2016年后才普及']];
    paras.forEach((para,i)=>{ for(const [re,y,msg] of eraRules) if(planYear<y&&re.test(para)) add('error','行程时间',`年代交通穿帮：故事时间${planYear}年，${msg}`,i+1,'换成当年代的交通：步行/自行车/大巴/绿皮火车/飞机（看地图年代栏）'); });
  }
  const aliasList=[];
  for(const pl of map.places) for(const a of [...(pl.aliases||[]),pl.name]) if(a&&a.length>=2) aliasList.push([a,pl.name]);
  aliasList.sort((x,y)=>y[0].length-x[0].length);
  const scenePlace=sent=>{
    if(/回忆|想起|电话|视频通话|照片|听说|梦里|新闻|羡慕|想去|打算去|以后去/.test(sent)) return null;
    for(const [alias,name] of aliasList){
      let idx=sent.indexOf(alias);
      while(idx>=0){
        const before=sent.slice(Math.max(0,idx-8),idx), after=sent.slice(idx+alias.length,idx+alias.length+8);
        if(/(在|到|回|去|抵达|来到|回到|赶到|出发|住|站在|坐在|离开|从|到了|回到了|来到了|抵达了)$/.test(before)||/^(的宿舍|的家|的街|的车站|的机场|这边|那边|出发|回来|到了)/.test(after)||idx<=2) return name;
        idx=sent.indexOf(alias,idx+alias.length);
      }
    }
    return null;
  };
  const modeHours=(route,sent)=>{
    const modes=[['绿皮火车',/绿皮|慢车|火车/],['动车/高铁',/高铁|动车/],['飞机',/飞机|航班|飞去|飞到/],['大巴',/大巴|班车|客车/],['开车/打车',/开车|打车|自驾/],['自行车',/自行车|骑车/],['步行',/走路|步行|走着/]];
    for(const [mode,re] of modes) if(re.test(sent)){ const o=(route.options||[]).find(x=>x.mode===mode); if(o) return {mode,hours:o.hours}; }
    return null;
  };
  let curPlace=null,curClock=null,dayBase=0,pendingDur=null,pendingSent='';
  paras.forEach((para,pi)=>{
    for(const sent of para.split(/(?<=[。！？\n])/).filter(x=>x.trim())){
      if(/第二天|次日|翌日|隔天/.test(sent)) dayBase+=24;
      else if(/几天后|一周后|半个月后|一个月后|半年后|一年后|多年后|后来/.test(sent)){ curClock=null; }
      let clock=null;
      for(const [w,h] of TIME_MARKS) if(sent.includes(w)){ clock=dayBase+h; break; }
      const hm=sent.match(/(凌晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*(\d{1,2})点/);
      if(hm){ let h=Number(hm[2]); if(/下午|傍晚|晚上|夜里/.test(hm[1]||'')&&h<12) h+=12; clock=dayBase+h; }
      const place=scenePlace(sent);
      // 明说耗时：坐了X小时从A到B / X小时后到了B
      const durM=sent.match(/(?:坐了?|乘|开了?|走|飞|赶路|路上|用了?|花了?)\s*([一两二三四五六七八九十\d]+(?:\.\d+)?|半)\s*(?:个)?小时/)||sent.match(/([一两二三四五六七八九十\d]+(?:\.\d+)?|半)\s*(?:个)?小时后/);
      const stated=(durM?(CN_NUM[durM[1]]??Number(durM[1])):null)??pendingDur;
      const sentForMode=sent+' '+pendingSent;
      if(place&&curPlace&&place!==curPlace){
        const route=routeLookup(map,curPlace,place);
        const mh=modeHours(route,sentForMode);
        const need=mh?mh.hours:route.minHours;
        if(need!=null&&need>1){
          if(stated!=null&&stated<need*0.85)
            add('error','行程时间',`行程时间错位：${curPlace}到${place}约${route.distanceKm||'?'}公里，${mh?mh.mode+'约'+mh.hours+'小时':'最快也要约'+Math.round(need*10)/10+'小时'}，正文却只用了${stated}小时`,pi+1,'按地图改耗时/交通，或把出发时间提前、加转车过夜交代');
          else if(clock!=null&&curClock!=null&&clock>=curClock&&(clock-curClock)<need*0.85)
            add('error','行程时间',`行程时间错位：前面还在${curPlace}，${Math.round((clock-curClock)*10)/10}小时后就到了${place}（约${route.distanceKm||'?'}公里，${mh?mh.mode+'约'+mh.hours+'小时':'最快也要约'+Math.round(need*10)/10+'小时'}），等于瞬移`,pi+1,'按地图算行程：提前出发、写清交通与转车，远途该过夜过夜');
          else if(/一转眼|眨眼间|瞬间|下一秒|转眼就/.test(sent)&&(route.distanceKm||0)>100)
            add('error','行程时间',`行程时间错位：${curPlace}到${place}约${route.distanceKm}公里，不能一转眼就到`,pi+1,'写清交通工具与耗时，远途至少半天到数天');
        }
      }
      if(place){ curPlace=place; pendingDur=null; pendingSent=''; if(clock!=null) curClock=clock; else if(stated!=null&&curClock!=null) curClock+=stated; }
      else if(durM){ pendingDur=stated; pendingSent=sent; }
      else if(clock!=null&&curPlace) curClock=clock;
    }
  });
}

function detailCheck(project, ch, paras){
  const issues=[]; const add=(level,type,msg,para,suggest)=>issues.push({level,type,msg,chapter:ch.num,paragraph:para||null,suggest:suggest||''});
  const content=ch.content||'';
  const chars=(project.settings?.characters||[]).filter(c=>c.name);
  const folk=String(project.settings?.folkRules||'');
  const settingsText=JSON.stringify(project.settings||{});
  const planYear=(String(ch.plan?.storyTime||'').match(/(19|20)\d{2}/)||[])[0];
  // —— 生活常识 / 物理 / 做饭流程 ——
  const commonRules=[
    [/(竹编|竹篓|鱼篓|竹篮|竹筐)[^。！？\n]{0,36}(半篓水|装了?[^。！？\n]{0,8}水|灌[^。！？\n]{0,8}水|盛[^。！？\n]{0,6}水)/,'竹编容器会漏水，不能装水（鱼篓/竹篓装半篓水不合常理）','鱼放湿芋叶/湿布上拎回，倒进水盆养；或换桶/盆装水'],
    [/(蒸过|蒸好|蒸熟|煮熟|炒好|炖好|做好)的?[^。！？\n]{0,16}(鱼|菜|肉|饭)[^。！？\n]{0,28}(再洗|洗了?一遍|洗了洗|冲洗|涮一涮|拿去洗|又洗)/,'做熟的食物不能再洗一遍（蒸过的鱼再洗流程倒置）','洗净在下锅前完成；蒸坏了就处理掉，重新备新食材'],
    [/(先蒸|蒸完|蒸好)[^。！？\n]{0,20}(再洗|后洗|洗净)/,'做饭流程倒置：先蒸后洗','顺序改成洗净→处理→下锅蒸'],
    [/生鱼[^。！？\n]{0,18}挑刺/,'生鱼没法挑刺（刺要蒸熟后才好挑）','蒸熟后再剔刺，或只去鳞去内脏'],
    [/(小鱼|小鲫鱼|小虾|小泥鳅)[^。！？\n]{0,30}(从[^。！？\n]{0,10}(手|指缝|掌心|手心)[^。！？\n]{0,10}(挣脱|逃跑|逃走|滑出|蹦出|钻出)|挣脱[^。！？\n]{0,10}(手|掌心))/,'小鱼力气小，没法从人手上挣脱逃跑','改成合手前先摆尾钻回石缝/水草，只捧住一捧水'],
    [/(隆冬|寒冬|大冬天|数九寒天)[^。！？\n]{0,24}(摘西瓜|吃冰棍|穿短袖|荷花开|下河游泳)/,'季节物产对不上：隆冬出现盛夏事物','换成当季物产衣着，或改季节交代'],
    [/(盛夏|大夏天|三伏天)[^。！？\n]{0,24}(穿棉袄|烤火取暖|雪花飘|结冰|冻得发抖)/,'季节物产对不上：盛夏出现隆冬事物','换成当季物产衣着，或改季节交代'],
    [/(猫|狗)[^。！？\n]{0,10}(吃巧克力|喝咖啡|吃洋葱|吃葡萄)/,'猫狗不能吃巧克力/咖啡/洋葱/葡萄，有毒','换成猫粮、小鱼干等能吃的食物'],
  ];
  paras.forEach((para,i)=>{
    for(const [re,msg,sug] of commonRules){
      if(re.test(para) && !/不能装|装不住|没法装|不会再洗|不用再洗/.test(para))
        add('error','生活常识',msg,i+1,sug);
    }
    // 年代物件：以细纲故事时间年份为准
    if(planYear){
      const y=Number(planYear);
      if(y<2005 && /(微信|扫码支付|外卖软件|外卖APP|智能手机|刷短视频)/.test(para))
        add('error','生活常识',`年代物件穿帮：故事时间${y}年，还没有微信/扫码支付/外卖软件这类东西`,i+1,'换成当年代的物件与联系方式');
      else if(y<1998 && /(手机|电脑上网|发短信|QQ)/.test(para))
        add('warn','生活常识',`年代物件可疑：故事时间${y}年，手机/上网在乡下还不普及`,i+1,'确认年代，或换成座机/写信/赶集带话');
    }
    // 聘猫规矩：设定里写了聘猫，正文却说买猫
    if(/聘猫|纳猫/.test(folk+settingsText) && /(买了?一只猫|买猫|花钱买[^。]{0,8}猫)/.test(para))
      add('warn','生活常识','民俗规矩冲突：讲究聘猫的家庭养猫不说买、说聘（下聘礼、写纳猫契）',i+1,'改成按规矩聘猫：几条小鱼作聘礼，聘完猫才住进家');
  });
  // —— 动物说话（娘娘开口） ——
  const animalCanTalk=/猫能说话|动物能说话|开口说人话|成仙后开口|能口吐人言/.test(folk+settingsText);
  if(!animalCanTalk) for(const c of chars.filter(isAnimalChar)){
    paras.forEach((para,i)=>{
      const speak=new RegExp(c.name+'[^。！？\\n]{0,14}(开口说道|开口说|说道|喊道|问道|说[：:])');
      const quoted=new RegExp('[“「][^”」]{1,60}[”」][^。！？\\n]{0,10}'+c.name+'[^。！？\\n]{0,6}(说|道|喊|问)');
      if(speak.test(para)||quoted.test(para))
        add('error','生活常识',`「${c.name}」是动物，不能开口说人话（除非设定明确写了能说话）`,i+1,'改成喵一声/动作神态表意，傲娇劲儿用姿态写');
    });
  }
  // —— 在场人物：细纲在场名单外的人说话 / 明确不在场又说话 ——
  const castRaw=ch.plan?.cast||ch.plan?.present||ch.plan?.characters||'';
  const cast=Array.isArray(castRaw)?castRaw:String(castRaw).split(/[，,、\s]/).filter(Boolean);
  const speakRe=name=>new RegExp(name+'[^。！？\\n]{0,12}(说道|喊道|问道|开口|说[：:]|道[：:])');
  if(cast.length) for(const c of chars){
    if(cast.includes(c.name)) continue;
    paras.forEach((para,i)=>{ if(speakRe(c.name).test(para)) add('error','在场人物',`「${c.name}」不在本章细纲在场名单（${cast.join('、')}）里，却在现场说话`,i+1,'要么把人写进在场名单并交代到场，要么删掉这句台词'); });
  }
  for(const c of chars){
    let absentAt=-1;
    paras.forEach((para,i)=>{
      if(new RegExp(c.name+'[^。！？\\n]{0,16}(不在家|不在场|没在家|没来|不在|去了外地|在外地|还在学校|还在单位)').test(para)) absentAt=i;
      if(absentAt>=0 && i>absentAt && speakRe(c.name).test(para)){
        const between=paras.slice(absentAt,i+1).join('');
        if(!new RegExp(c.name+'[^。！？\\n]{0,16}(回来|到家|进门|赶到|出现|推门)').test(between))
          add('error','在场人物',`「${c.name}」前面写了不在场，后面没交代回来就开口说话`,i+1,'补一句到场交代，或把台词给在场的人');
      }
    });
  }
  // —— 时间顺序：年份/年龄倒退（回忆标记豁免） ——
  const recall=/回忆|想起|那年|小时候|当年|从前|以前|往事|记得/.test(content.slice(0,400));
  let maxYear=0;
  paras.forEach((para,i)=>{
    for(const m of para.matchAll(/(19|20)\d{2}年/g)){
      const y=Number(m[0].slice(0,4));
      if(maxYear && y<maxYear-1 && !/回忆|想起|那年|小时候|当年|从前|以前|往事/.test(para))
        add('error','时间顺序',`年份倒退：前面已到${maxYear}年，这里又回到${y}年且无回忆交代`,i+1,'核对时间线锚点，改年份或补回忆标记');
      if(y>maxYear) maxYear=y;
    }
  });
  const prev=project.chapters.find(c=>c.num===ch.num-1);
  if(prev?.content && !recall){
    const prevYears=[...prev.content.matchAll(/(19|20)\d{2}年/g)].map(m=>Number(m[0].slice(0,4)));
    const curYears=[...content.slice(0,800).matchAll(/(19|20)\d{2}年/g)].map(m=>Number(m[0].slice(0,4)));
    if(prevYears.length&&curYears.length&&Math.max(...curYears)<Math.max(...prevYears)-1)
      add('error','时间顺序',`与上章时间倒退：上章已到${Math.max(...prevYears)}年，本章开头回到${Math.max(...curYears)}年`,1,'核对分卷年代范围，改年份或补回忆交代');
  }
  let maxAge=0;
  paras.forEach((para,i)=>{
    for(const m of para.matchAll(/(?:他|她|主角|陈闲)?\s*(\d{1,2})\s*岁/g)){
      const a=Number(m[1]); if(a<3||a>90) continue;
      if(maxAge && a<maxAge-2 && !/回忆|想起|小时候|当年|那年/.test(para))
        add('warn','时间顺序',`年龄倒退：前面写过${maxAge}岁，这里变成${a}岁`,i+1,'按出生年份核对年龄');
      if(a>maxAge) maxAge=a;
    }
  });
  // —— 代词指代 ——
  for(const c of chars){
    const g=charGender(c); if(!g||isAnimalChar(c)) continue;
    const wrong=g==='f'?'他':'她';
    paras.forEach((para,i)=>{
      for(const sent of para.split(/[。！？\n]/)){
        if(sent.includes(c.name) && new RegExp('^[，、]?\\s*'+wrong+'(?!们)').test(sent.slice(sent.indexOf(c.name)+c.name.length))){
          const others=chars.filter(x=>x!==c&&charGender(x)!==g&&sent.includes(x.name));
          if(!others.length) add('warn','代词指代',`「${c.name}」是${g==='f'?'女性':'男性'}，同句却用「${wrong}」指代`,i+1,`改成「${g==='f'?'她':'他'}」或直接写名字`);
        }
      }
    });
  }
  paras.forEach((para,i)=>{
    // 它指人
    for(const c of chars.filter(x=>!isAnimalChar(x))){
      if(new RegExp(c.name+'[^。！？\\n]{0,20}它').test(para))
        add('warn','代词指代',`「${c.name}」是人，同句用「它」指代不对`,i+1,'改成他/她或写名字');
    }
  });
  // —— 语言AI味/书面腔 ——
  let writtenHits=[];
  paras.forEach((para,i)=>{
    for(const w of ARCHAIC_WORDS) if(para.includes(w))
      add('warn','语言AI味',`古代说法「${w}」：主角是现代人，日常文不用文言词（时辰→小时/时候，半晌→好一会儿）`,i+1,'换成现代日常说法');
    for(const w of WRITTEN_WORDS) if(para.includes(w)) writtenHits.push({w,para:i+1});
  });
  const distinct=[...new Set(writtenHits.map(h=>h.w))];
  if(distinct.length>=3)
    add('warn','语言AI味',`书面腔/AI味偏重：本章出现${distinct.slice(0,6).join('、')}等${distinct.length}种书面词`,writtenHits[0].para,'换成通俗日常说法：具体、像人说话，不书面不严肃，少排比抒情和总结金句');

  // —— 人物关系：本该认识却写成不认识 / 通讯年代 ——
  const _graph=projectRelations(project);
  if(_graph.edges.length){
    paras.forEach((para,i)=>{
      for(const e of _graph.edges){
        for(const [a,b] of [[e.from,e.to],[e.to,e.from]]){
          if(new RegExp(a+'[^。！？\\n]{0,14}(不认识|没见过|第一次见|素不相识|陌生人)[^。！？\\n]{0,10}'+b).test(para)||new RegExp(b+'[^。！？\\n]{0,10}(是)?陌生人').test(para)&&para.includes(a))
            add('error','人物关系',`关系脱节：「${a}」与「${b}」是${e.label}，本该认识，正文却写成不认识/第一次见`,i+1,'按关系导图改：熟人相见的语气与称呼，儿时玩伴/亲属更不能生分');
        }
      }
      if(planYear&&planYear<2010&&/(微信视频|视频通话)/.test(para))
        add('error','人物关系',`通讯年代穿帮：故事时间${planYear}年，微信视频通话还没日常化`,i+1,'换成当年代联系：赶集带话/座机/短信/QQ（看年份）');
      if(planYear&&planYear<2005&&/微信/.test(para)&&!/生活常识/.test(para))
        add('warn','人物关系',`通讯年代可疑：故事时间${planYear}年还没有微信`,i+1,'换成座机/短信/QQ/写信带话');
    });
  }
  travelCheck(project, ch, paras, add);
  // 每章每类封顶4条，防刷屏（同类合并在checkProject再做一层）
  const capped=[]; const perType={};
  for(const it of issues){ perType[it.type]=(perType[it.type]||0)+1; if(perType[it.type]<=4) capped.push(it); }
  return capped;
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
  // 连贯：只查真断裂。日常治愈文每章一件小事、自然换场是常态，放宽；
  // 细纲钩子里的元话术（导入补全/留余味引小事等）是写作提示，不是正文必须回扣的内容
  const daily=/日常|治愈|种田|慢生活|轻喜剧|田园/.test(JSON.stringify([project.genre,project.idea,project.settings?.theme,project.settings?.rhythm].filter(Boolean)));
  const hookRaw=String(prev?.plan?.hook||'');
  const hookConcrete=hookRaw
    .replace(/【[^】]*】/g,'')
    .replace(/结尾留一点余味或小钩子|引出下一件小事|留一点余味|留个小钩子|章末钩子|钩子|待确认|导入自动补全/g,'')
    .replace(/[，。！？、；：「」""\s]/g,'');
  if(hookConcrete.length>=8){
    const keys=[]; for(let i=0;i+3<=hookConcrete.length;i+=3) keys.push(hookConcrete.slice(i,i+3));
    const head=ch.content.slice(0,600);
    // 只有具体悬念（谁/突然/电话/敲门等）未接才算问题；日常文降为提示，非日常才警告
    const suspense=/谁|突然|电话|敲门|门外|失踪|秘密|真相|危险|出事/.test(hookRaw);
    if(keys.length && !keys.some(k=>head.includes(k)) && suspense)
      add(daily?'info':'warn','连贯',`本章开头未接住上章具体悬念「${hookRaw.slice(0,40)}」`,1,'开头回扣上章悬念的关键人/事/物');
  }
  if(prev?.content){
    const prevTail=prev.content.slice(-200), head=ch.content.slice(0,300);
    const sceneWords=['第二天','次日','翌日','与此同时','另一边','回到','来到','清晨','夜里','傍晚','早上','中午','下午','晚上','周末','几天后','后来','这天','那天','饭后','睡前','醒来','出门','回家','院子','厨房','学校','路上'];
    // 真断裂：上章结尾话说一半/对话未闭合，本章开头无时间场景交代且人物全换
    const unfinished=/[“「『][^”」』]*$/.test(prevTail.trim()) || /[，、：；…—]$/.test(prevTail.trim());
    const prevNames=(project.settings?.characters||[]).map(c=>c.name).filter(n=>n&&prevTail.includes(n));
    const headHasPerson=prevNames.some(n=>head.includes(n)) || /他|她|我/.test(head.slice(0,80));
    if(unfinished && !sceneWords.some(w=>head.includes(w)) && !headHasPerson)
      add('warn','连贯','与上章真断裂：上章结尾未收束，本章开头无时间/场景/人物交代',1,'开头补一句时间或场景过渡，接住上章未完的话');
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
  issues.push(...detailCheck(project, ch, paras));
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

  // 生成前硬规则注入（时间线锚点/在场名单/代词/常识/通俗语言/民俗规矩）
  const castRaw=ch?.plan?.cast||ch?.plan?.present||ch?.plan?.characters||'';
  const castList=Array.isArray(castRaw)?castRaw.join('、'):String(castRaw||'');
  const charNames=(project.settings?.characters||[]).map(c=>c.name).filter(Boolean).join('、');
  const stateLoc=(project.state?.characters||[]).map(c=>`${c.name}@${c.location||'?'}`).join('、');
  lines.push('【细节硬规则·防常识错误】');
  lines.push('1. 时间线锚点：严格按细纲故事时间和分卷年代推进，年份/年龄/季节只能往前走；写回忆必须明说「想起/那年」。年代物件对齐年份，没发明的东西不许出现。');
  lines.push('2. 在场人物：本章在场名单='+(castList||'（细纲未填，只写细纲和上章结尾里在场的人）')+'。不在场的人不许说话、不许被对话；人到场/离场要有一句交代，不瞬移。人物状态位置：'+(stateLoc||'（无）')+'。主要人物：'+(charNames||'（无）')+'。');
  lines.push('3. 代词指代：他/她/它分清，女性用她、男性用他、动物用它或名字；一句里指代不明就直接写名字。对话归属写清谁说的。');
  lines.push('4. 生活常识：竹编鱼篓/竹篓会漏水不能装水；做饭顺序洗净→处理→下锅，蒸熟的食物不再洗，生鱼不挑刺；小鱼力气小挣不脱人手；季节物产衣着对齐；猫狗不吃巧克力咖啡洋葱葡萄；动物不说人话，用动作神态表意（设定明确允许除外）。');
  lines.push('5. 语言通俗：休闲日常就说人话，具体、像人说话，不书面不严肃；不用时辰/半晌/须臾等文言词（时辰说小时/时候），少排比抒情、空泛感慨和总结式金句，少仿佛/宛如/不禁这类书面词。主角是现代人，用现代说法。');
  const folk=project.settings?.folkRules;
  if(folk) lines.push('6. 民俗规矩与常识禁忌（必须遵守）：\n'+(typeof folk==='string'?folk:JSON.stringify(folk)));
  else lines.push('6. 民俗规矩：涉及婚丧嫁娶、养猫养狗、祭祀节气等讲究规矩的事，先按老规矩写（如养猫叫聘猫：下聘礼、写纳猫契，聘完猫才住进家），不许想当然。');
  const _rel=[ch?.plan?.core,ch?.plan?.conflict,ch?.plan?.hook,ch?.plan?.location,stateLoc].filter(Boolean).join(' ');
  const _mt=mapText(project,_rel);
  if(_mt) lines.push('7. 地图与行程（硬规则，防时间错位）：\n'+_mt+'\n跨地点必须按上表距离选交通工具、算耗时：出发/到达时间要对得上，远途写清转车与过夜；不能上午在乡下、中午到哈尔滨。年代没开通的交通（高铁约2010年后逐步开通、网约车2013年后）不许出现。细纲与正文都要写清本章地点与行程。');
  else lines.push('7. 地图与行程：本作品还没生成地图，先在设定关点「根据梗概生成地图」；跨地点行程按真实距离算耗时，远途不许瞬移。');
  const _rt=relationsText(project,_rel+' '+castList);
  if(_rt) lines.push('8. 人物关系导图（防脱节防断档）：\n'+_rt+'\n本该认识的人不许写成不认识/第一次见；亲属与儿时玩伴长大后也要有联系（节假日聚会、电话群聊、乡村互相听说），联系方式对齐年代（微信视频2010年后才日常）。久未出场的亲人朋友用一句电话/听说/聚会带过，不许突然消失。');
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
    const existingVolumes = Array.isArray(project.outline?.volumes) ? project.outline.volumes : [];
    const existingChapters = (project.chapters || []).slice(0, 30).map(c => ({ num: c.num, title: c.title, plan: c.plan }));
    return chatStream({ kind: 'setting', messages: [
      { role: 'system', content: renderPrompt('outline_system', {}) },
      { role: 'user', content: renderPrompt('outline_user', {
        setting: settingSummary(project),
        volumes: existingVolumes.length || 3,
        chapters: Math.max(30, existingChapters.length),
        target_words: project.target_words || 2500,
        existing_volumes: existingVolumes.length ? JSON.stringify(existingVolumes, null, 2) : '（无）',
        existing_chapters: existingChapters.length ? JSON.stringify(existingChapters, null, 2) : '（无）', checks: checkPromptBlock(project, (existingChapters[0]?.num)||1),
      }) },
    ], onDelta: s => sendSse('delta', { text: s }), signal });
  },
  async chapterPlan(project, num, signal) {
    const prev = project.chapters.find(c => c.num === num - 1);
    return chatStream({ kind: 'setting', messages: [
      { role: 'system', content: renderPrompt('chapter_plan_system', {}) },
      { role: 'user', content: renderPrompt('chapter_plan_user', {
        num, setting: settingSummary(project), outline: JSON.stringify(project.outline || {}),
        prevTitle: prev ? prev.title : '（无，本章是第一章）', prevEnding: prev ? (prev.content || '').slice(-600) : '',
        state: JSON.stringify(project.state || {}), checks: checkPromptBlock(project, num),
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
    if (missing.length) ensurePlans(projectId, missing); // 30章后一次生成10章自动续细纲
    const chapters2 = nums.map(n => loadProject(projectId).chapters.find(c => c.num === n));
    chapters.splice(0, chapters.length, ...chapters2);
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
  async map(project, signal, useModel = true) {
    const text = [project.title, project.genre, project.idea, settingSummary(project),
      (project.outline?.volumes || []).map(v => v.title + ' ' + (v.summary || '')).join('\n')].filter(Boolean).join('\n');
    let map = buildMapFromText(text, project.settings?.map);
    const cfg = getSettings();
    if (useModel && cfg.baseUrl && cfg.model) {
      try {
        const out = await chatStream({ kind: 'setting', messages: [
          { role: 'system', content: renderPrompt('map_system', {}) },
          { role: 'user', content: renderPrompt('map_user', { idea: project.idea || '', setting: settingSummary(project), volumes: (project.outline?.volumes || []).map(v => v.title + '：' + (v.summary || '')).join('\n') }) },
        ], onDelta: () => {}, signal });
        const gen = normalizeMap(parseJsonLoose(out));
        // 模型补充的地点/路线并入；已知距离以本地约数/手改为准，不被模型改小
        const names = new Set(map.places.map(x => x.name));
        for (const pl of gen.places) if (!names.has(pl.name)) map.places.push(pl);
        const keys = new Set(map.routes.map(r => routeKey(r.from, r.to)));
        for (const r of gen.routes) if (!keys.has(routeKey(r.from, r.to))) map.routes.push(r);
        map = normalizeMap(map);
      } catch (e) { if (e.name === 'AbortError') throw e; map.note = (map.note || '') + '（模型补充失败，已用梗概自动提取：' + e.message + '）'; }
    }
    return map;
  },
  async relations(project, signal, useModel = true) {
    const text = [project.title, project.genre, project.idea, settingSummary(project),
      (project.outline?.volumes || []).map(v => v.title + ' ' + (v.summary || '')).join('\n')].filter(Boolean).join('\n');
    let graph = buildRelationsFromText(text, project.settings?.characters || [], project.settings?.relations);
    const cfg = getSettings();
    if (useModel && cfg.baseUrl && cfg.model) {
      try {
        const out = await chatStream({ kind: 'setting', messages: [
          { role: 'system', content: renderPrompt('relations_system', {}) },
          { role: 'user', content: renderPrompt('relations_user', { idea: project.idea || '', setting: settingSummary(project), volumes: (project.outline?.volumes || []).map(v => v.title + '：' + (v.summary || '')).join('\n') }) },
        ], onDelta: () => {}, signal });
        const gen = normalizeRelations(parseJsonLoose(out));
        const names = new Set(graph.nodes.map(x => x.name));
        for (const n of gen.nodes) if (!names.has(n.name)) graph.nodes.push(n);
        const keys = new Set(graph.edges.map(e => [e.from, e.to].sort().join('|') + '|' + e.label));
        for (const e of gen.edges) if (!keys.has([e.from, e.to].sort().join('|') + '|' + e.label)) graph.edges.push(e);
        graph = normalizeRelations(graph);
      } catch (e) { if (e.name === 'AbortError') throw e; graph.note = (graph.note || '') + '（模型补充失败，已用梗概自动提取：' + e.message + '）'; }
    }
    return graph;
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
// 章节标题：占位名判定 + 从细纲/分卷事件句提炼具体章名（导入种子、生成大纲、一键补齐共用）
function isPlaceholderTitle(title) {
  const t = String(title || '').trim();
  return !t || /待定|未命名|无标题/.test(t) || /^第[\d一二三四五六七八九十百]+章$/.test(t) || /^开篇$/.test(t);
}
function titleClauses(text) {
  let s = cleanMd(text)
    .replace(/【导入自动补全·待确认】/g, '')
    .replace(/围绕「([^」]+)」展开.*$/s, '$1')
    .replace(/^(核心事件|小高潮分布|人物圈|三花娘娘戏份|修为进度|赚钱|起伏预案|冲突|钩子|事件)[:：]\s*/gm, '')
    .replace(/章节范围[:：][^\n]*/g, '');
  const out = [];
  for (const part of s.split(/[\n。；;！？!?]+/)) {
    for (let clause of part.split(/[，,、：:]/)) {
      clause = clause.replace(/（[^）]*）/g, '').replace(/[（）()]/g, '')
        .replace(/^[-*\d.、\s]+/, '').replace(/^(然后|后来|接着|于是|但是|不过|只是|只|还|也|又|再|就|把|被)/, '').trim();
      clause = clause.replace(/(的日常|这件小事|一件小事)$/, '').trim();
      if (clause.length < 4 || clause.length > 30) continue;
      if (/待确认|自动补全|每章|每\d|小高潮|中高潮|核心事件|人物圈|章节范围|第\d+\s*[-–—~]\s*\d+\s*章|付出有回响|轻轻推一下|引出下一|结尾留|不虐主|当章化解|一笔带过|笔墨|为主|分布|钉卷|小事件|节奏|爽点/.test(clause)) continue;
      if (!out.includes(clause)) out.push(clause);
    }
  }
  return out;
}
// 统一章名风格：日常治愈短句式，4–10 字，名词/动作短语，无标点、无残片、无元话术，全书一致
function normalizeTitleStyle(raw) {
  let t = cleanMd(raw)
    .replace(/^第[\d一二三四五六七八九十百]+章[\s·:：-]*/, '')
    .replace(/[《》「」『』“”"'，。；：、！？!?·…—\-_()（）【】\[\]\s+＋/\\|]/g, '')
    .replace(/^(核心事件|冲突|钩子|事件)/, '')
    .replace(/(的日常|这件小事|一件小事|的事情|这件事)$/, '')
    .trim();
  if (!t || isPlaceholderTitle(t)) return '';
  if (/待确认|自动补全|核心事件|小高潮|中高潮|章节范围|付出有回响|轻轻推一下|引出下一|结尾留|戏份|钩子|纠纷|副线|选品|风口|锦上添花|不自知|掉书袋|鸡毛蒜皮|被欺负|日常里|人物圈|修为进度|起伏预案|赚钱方式|落点|爽点|节奏|分布|钉卷|一笔带过|为主|笔墨|全文|通顺|起承转合|流水账|不要|文脉|源头|闯荡|琐事|贵妇|嫌弃|告别|毕业后散|不懂生意|已经是|只是|仙人处理|多年以后|成仙以后|岁月日常|慢慢成仙|合法|治愈|喜剧|逆袭|祖先|贯穿|全书|离世|孤儿|过程|镇场|讲理|滚得|很小的时候|一句话就把|定调|主题|风格|符合|方式|人生|岁月|一生|永远|松软|垫子|开篇方向|结束时|已经成仙|家庭美满|生意失败|解决问题|言谈有来处|蹭饭都是|后代来访|压箱底|陪伴|美满|失败|问题|写到未来|待人接物|遇到挫折|记得这帮人|看得很淡|气质懒散|分寸|挫折/.test(t)) return '';
  if (t.length > 10) {
    const cut = t.slice(0, 10);
    let natural = -1;
    for (const ch of ['的','了','里','边','上','下','和','与']) natural = Math.max(natural, cut.lastIndexOf(ch));
    t = (natural >= 5 ? cut.slice(0, natural + 1) : cut).replace(/[的了和与在把被就也还又再]$/, '');
  }
  t = t.replace(/^[他她我你它]/, '').replace(/[的了和与在把被就也还又再]$/, '');
  return t.length >= 4 && t.length <= 10 ? t : '';
}
function isUnifiedTitle(title) {
  const t = String(title || '').trim();
  return t.length >= 4 && t.length <= 10 && normalizeTitleStyle(t) === t && !/^[他她我你]/.test(t);
}
function titleScore(t) {
  let sc = 0;
  if (t.length >= 5 && t.length <= 9) sc += 3;
  if (/的|里|边|上|下|旁|前|后/.test(t)) sc += 2;
  if (/猫|书|鱼|庙|集|糖|饭|茶|雨|雪|风|月|花|树|河|山|田|院|屋|灯|信|梦|年|春|夏|秋|冬/.test(t)) sc += 1;
  if (/发现|决定|开始|觉得|知道|想要|因为|所以|但是|然后|后来|事情|问题|时候|进行|通过|对于|关于/.test(t)) sc -= 4;
  if (/^[他她我你]/.test(t)) sc -= 3;
  return sc;
}
function trimTitle(t) { return normalizeTitleStyle(t); }
// variant 用于同一事件句轮换多章时取不同分句；used 保证标题互不重复；候选按统一风格评分排序
function deriveChapterTitle(text, num, used, variant = 0, fallbackText = '') {
  const raw = [...titleClauses(text), ...titleClauses(fallbackText)];
  const seen = new Set(); const cands = [];
  for (const c of raw) { const n = normalizeTitleStyle(c); if (n && !seen.has(n)) { seen.add(n); cands.push(n); } }
  cands.sort((a, b) => titleScore(b) - titleScore(a));
  const start = cands.length ? ((variant % cands.length) + cands.length) % cands.length : 0;
  // variant 只在同分候选间轮换，避免每章都取最高分同一句
  const topScore = cands.length ? titleScore(cands[0]) : 0;
  const top = cands.filter(c => titleScore(c) >= topScore - 1);
  const ordered = [...top.slice(start % Math.max(top.length,1)), ...top.slice(0, start % Math.max(top.length,1)), ...cands.filter(c => !top.includes(c))];
  if (ordered.length && topScore >= 4) for (const cand of ordered) if (!used.has(cand)) { used.add(cand); return cand; }
  const pool = ['林子里的风','溪边的小鱼','灶台边的饭香','赶集的日子','放学路上','院子里的猫','田埂上的影子','冬夜的被窝','山货小摊','邻里小事','书页的微光','猫爪边的书','河边的钓竿','老屋的灯火','乡间小路','石头上的猫','田野的风','小院的晚饭','集市的糖人','雨后的屋檐'];
  for (let k = 0; k < pool.length; k++) { const cand = pool[(num - 1 + k) % pool.length]; if (!used.has(cand)) { used.add(cand); return cand; } }
  for (const cand of ordered) if (!used.has(cand)) { used.add(cand); return cand; }
  const base = cands[0] || '日常里的小事';
  for (const suffix of ['之后','那天','小记','余味','新篇','时光']) {
    const cand = normalizeTitleStyle(base.slice(0, 8) + suffix);
    if (cand && !used.has(cand)) { used.add(cand); return cand; }
  }
  const cand = normalizeTitleStyle(base.slice(0, 7) + '日常' + num) || `日常小事${num}`;
  used.add(cand); return cand;
}
// 给一批章节统一标题：all=true 时乱标题（非统一风格）也重整，已统一的保留；只改标题不动正文
function unifyChapterTitles(chapters, contextText = '', all = false) {
  const used = new Set(chapters.map(c => String(c.title || '').trim()).filter(t => isUnifiedTitle(t)));
  let filled = 0;
  for (const c of chapters) {
    if (isUnifiedTitle(c.title)) continue;
    if (!all && !isPlaceholderTitle(c.title)) continue;
    const plan = c.plan || {};
    const old = String(c.title || '').trim();
    // 先试把旧标题本身规范化（保留原意），不行再按细纲提炼
    const norm = normalizeTitleStyle(old);
    if (norm && !used.has(norm) && titleScore(norm) >= 0) { c.title = norm; used.add(norm); }
    else c.title = deriveChapterTitle([plan.core, plan.event, plan.conflict, plan.hook].filter(Boolean).join('。'), c.num, used, c.num - 1, contextText);
    if (c.title !== old) filled++;
  }
  return filled;
}
function fillPlaceholderTitles(chapters, contextText = '') { return unifyChapterTitles(chapters, contextText, false); }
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
    settings: { world: '', factions: '', powerSystem: '', mainConflict: '', pacing: '', theme: '', taboos: '', folkRules: '', ending: '', notes: '', ledger: '', bannedPhrases: '', characters: [] },
    outline: { volumes: [] }, style: { authors: '', features: '' }, foreshadows: [], sections: [], opening: '', state: { characters: [], timeline: [] }, chapterPlans: [] };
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
    else if (/民俗|规矩|聘猫|纳猫|常识禁忌/.test(h)) { appendField(draft.settings, 'folkRules', body); mapped = '设定·民俗规矩与常识禁忌'; }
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
    else if (/年代|时代背景|历史背景/.test(h)) { appendField(draft.settings, 'world', body); mapped = '设定·背景世界（年代线）'; }
    else if (/开篇|第一章方向|开局/.test(h)) { draft.opening = body; appendField(draft.settings, 'pacing', '【开篇方向】\n' + body); mapped = '设定·爽点节奏 + 第1章细纲种子'; }
    else if (/称呼|小秘密|独立生活|生活习惯|日常细节/.test(h)) {
      // 归到对应人物卡：标题含人名优先，否则独立生活归主角、称呼/小秘密归非主角第一人
      const chars = draft.settings.characters;
      const target = chars.find(c => c.name && h.includes(c.name)) || (/独立生活/.test(h) ? chars[0] : chars.find(c => c.role !== '主角') || chars[0]);
      if (target) { target.personality = (target.personality ? target.personality + '\n\n' : '') + `【${h}】\n` + body; mapped = `人物卡·${target.name}`; }
      else { appendNote(h, body); }
    }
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
  draft.genre = /日常|治愈/.test(all) && /修仙|成仙/.test(all) ? '都市日常·治愈仙侠' : /玄幻/.test(all) ? '玄幻' : /都市/.test(all) ? '都市' : /仙侠|修仙/.test(all) ? '仙侠' : /悬疑/.test(all) ? '悬疑' : '日常';
  fillImportDraft(draft, raw);
  // 创意页填完整梗概摘要，不得只剩一句定调
  if ((draft.idea || '').length < 300) {
    const clip = (s, n) => cleanMd(String(s || '')).replace(/\s+/g, ' ').slice(0, n);
    const parts = [];
    if (draft.genre) parts.push(`题材：${draft.genre}`);
    const core = draft.ideaFallback ? '' : clip(draft.idea, 300);
    if (core) parts.push(`核心梗概：${core}`);
    for (const c of (draft.settings.characters || []).filter(c => !String(c.personality || '').startsWith('【导入自动补全')).slice(0, 3)) {
      const desc = clip(c.personality, 260);
      if (c.name && desc) parts.push(`${c.role === '主角' ? '主角' : c.name}：${desc}`);
    }
    const findLine = kw => { for (const line of raw.split('\n')) { const t = cleanMd(line.replace(/^[-*\s]+/, '')); if (!t.startsWith('#') && !t.startsWith('|') && kw.some(k => t.includes(k)) && t.length > 20) return t; } return ''; };
    if (!parts.some(p => p.startsWith('主角'))) { const l = findLine(['陈闲1995', '名字：陈闲', '陈闲在农村']); if (l) parts.push('主角：' + clip(l, 300)); }
    if (!parts.some(p => p.includes('三花娘娘：'))) { const l = findLine(['三花娘娘只认', '三花猫，非常漂亮', '优雅的三花']); if (l) parts.push('三花娘娘：' + clip(l, 300)); }
    if (!core) { const l = findLine(['一人一猫', '相伴长大', '慢慢成仙，却']); if (l) parts.splice(1, 0, '核心梗概：' + clip(l, 300)); }
    if (draft.outline.volumes.length) parts.push('分卷：' + draft.outline.volumes.map((v, i) => `第${i + 1}卷《${v.title}》${v.chapterRange ? '（' + v.chapterRange + '）' : ''}`).join('；'));
    const theme = clip(draft.settings.theme, 400);
    if (theme) parts.push(`定调：${theme}`);
    const ending = clip(draft.settings.ending, 200);
    if (ending && !theme.includes(ending.slice(0, 30))) parts.push(`结局：${ending}`);
    if (parts.length > 1) { draft.idea = parts.join('\n'); draft.ideaFallback = false; }
  }
  return draft;
}
// ---------- 导入补全：梗概有的落格子，没有的给合理默认值并标注待确认，不留空 ----------
const AUTO = '【导入自动补全·待确认】';
function pickLines(raw, keywords, max = 6) {
  const out = [];
  for (const line of String(raw).split('\n')) {
    const t = cleanMd(line.replace(/^[-*\d.、\s]+/, ''));
    if (t.length < 8 || t.length > 220) continue;
    if (keywords.some(k => t.includes(k)) && !out.includes(t)) out.push(t);
    if (out.length >= max) break;
  }
  return out;
}
function fillImportDraft(draft, raw) {
  const st = draft.settings;
  const hero = st.characters[0]?.name || '主角';
  // 设定纠偏：自动补全不得与梗概矛盾，缺关键信息时按原文/分卷补齐
  const volList = draft.outline.volumes.map((v, i) => `第${i + 1}卷《${v.title}》${v.chapterRange ? '（' + v.chapterRange + '）' : ''}`).join('；');
  if (!st.world || st.world.length < 120 || !/资阳|乡下|1995/.test(st.world)) {
    const bits = pickLines(raw, ['1995', '资阳乡下', '年代线', '非典', '汶川', '疫情'], 5);
    const head = /资阳/.test(raw) ? '四川资阳乡下，1995年出生、故事从1995年往后走，结合真实年代事件落到小日子上。' : '';
    st.world = [head, volList ? '六卷轨迹：' + volList : '', bits.join('\n'), st.world && !st.world.startsWith(AUTO) ? st.world : ''].filter(Boolean).join('\n');
  }
  if (!st.factions || /朋友与家人是骨架/.test(st.factions) || !/哈工大|哈尔滨工业大学/.test(st.factions) || !/上海/.test(st.factions)) {
    const places = [];
    if (/陈家|父母/.test(raw)) places.push('陈家与乡邻（资阳乡下老家，家庭美满、耕读传家）');
    if (/哈工大|哈尔滨工业大学/.test(raw)) places.push('哈尔滨工业大学与大学同学（国防七子、航天强校，同学多在国内航天军工科研）');
    if (/上海/.test(raw)) places.push('上海职场与创业圈（打工、租房、智能硬件供应链、创业合伙与客户）');
    if (/资阳.*定居|定居.*资阳/.test(raw)) places.push('资阳城区/近郊定居（离成都近、陪父母方便）');
    const bits = pickLines(raw, ['资阳乡下', '哈尔滨工业大学', '上海打工', '上海创业', '资阳定居'], 5);
    st.factions = [places.join('\n'), bits.join('\n')].filter(Boolean).join('\n') || st.factions;
  }
  if (/修仙书页|练气|成仙|修为/.test(raw) && (!st.powerSystem || /无超自然/.test(st.powerSystem) || !/练气/.test(st.powerSystem))) {
    const bits = pickLines(raw, ['修仙书页', '书页', '练气', '慢慢成仙', '法术'], 6);
    st.powerSystem = '修仙书页：懵懂练会，练气随年月慢慢涨、慢慢成仙；无系统无宗门，法术只用于生活小事与保平安、克制使用，不用于争斗扬名、不用于生意谈判选址选客户。\n' + (st.powerSystem && !/无超自然/.test(st.powerSystem) ? st.powerSystem : bits.join('\n'));
  }
  if (st.ending && !/美满/.test(st.ending)) st.ending = '结局美满、平安顺遂，可以平庸但一定要平安。\n' + st.ending;
  if (!st.mainConflict || st.mainConflict.length < 100 || !/创业/.test(st.mainConflict)) {
    const bits = pickLines(raw, ['人生总有起伏', '创业不一帆风顺', '挫折', '低谷', '预案', '不虐主'], 6);
    st.mainConflict = '主线冲突是人生起伏：求学、打工、创业挫折、家人年迈、时代变化；不虐主，低谷有家人朋友托底、付出有回响，平安渡过。\n' + bits.join('\n') + (st.mainConflict && !st.mainConflict.startsWith(AUTO) ? '\n' + st.mainConflict : '');
  }
  // 背景世界
  if (!st.world) {
    const bits = pickLines(raw, ['出生于', '年代', '现代社会', '乡下', '城市'], 4);
    st.world = AUTO + '\n' + (bits.length ? bits.join('\n') : `故事发生在现代社会，围绕${hero}的日常生活展开；大事件只落到小日子上，不喧宾夺主。`) +
      (st.factions ? '\n\n【主要地点】\n' + st.factions.split('\n').filter(l => l.trim()).slice(0, 6).join('\n') : '');
  }
  // 主线冲突
  if (!st.mainConflict) {
    const bits = pickLines(raw, ['起伏', '挫折', '创业失败', '失业', '低谷', '冲突', '预案'], 6);
    st.mainConflict = AUTO + '\n' + (bits.length ? bits.join('\n') :
      `${hero}没有惊天动地的敌人，主线冲突是人生本身的起伏：求学、谋生、创业、家人年迈、时代变化。低谷有托底、平安渡过，付出有回响。`);
  }
  // 爽点节奏
  if (!st.pacing) {
    const bits = pickLines(raw, ['爽点', '每章', '小高潮', '小事件', '日常单元', '钩子', '余味'], 6);
    st.pacing = AUTO + '\n' + (bits.length ? bits.join('\n') :
      '日常单元剧：一章一件小事，小事件、小冲突、小收获，结尾留一点余味；大起伏按卷分布，低谷不超过一卷就好转。');
  } else if (!/每章|小高潮|节奏/.test(st.pacing)) {
    const bits = pickLines(raw, ['爽点', '每章', '小高潮', '小事件'], 4);
    if (bits.length) st.pacing += '\n\n' + bits.join('\n');
  }
  // 结尾定调
  if (!st.ending) {
    const bits = pickLines(raw, ['结局', '结尾', '美满', '平安顺遂'], 4);
    st.ending = AUTO + '\n' + (bits.length ? bits.join('\n') : '结局美满，主角平安顺遂，可以平庸但一定要平安。');
  }
  // 力量体系
  if (!st.powerSystem) st.powerSystem = AUTO + '\n无超自然力量体系（或梗概未提及）；如有金手指/系统，在此补明规则与代价，生成时严格按此执行。';
  // 地图与势力
  if (!st.factions) {
    const bits = pickLines(raw, ['乡下', '城市', '学校', '大学', '定居', '老家'], 5);
    st.factions = AUTO + '\n' + (bits.length ? bits.join('\n') : '主要地点待确认：老家、求学地、谋生地、定居地各一圈人，日常有人气。');
  }
  // 数值账本：无数值系统也要明说，不能留空
  if (!st.ledger) {
    const bits = pickLines(raw, ['好感', '数值', '进度条', '积分', '采集'], 4);
    st.ledger = bits.length ? AUTO + '\n' + bits.join('\n') + '\n（换算规则请按「来源 -> 目标 x倍率」一行一条补明）'
      : '无数值系统：本书不设好感/积分/进度条等数值结算，生成时不要自创数值面板。';
  }
  // 禁用句式：预置套话表直接落格子
  if (!st.bannedPhrases) st.bannedPhrases = DEFAULT_BANNED.join('\n');
  if (!st.taboos) {
    const bits = pickLines(raw, ['不写', '不要', '禁止', '不虐', '避坑'], 5);
    st.taboos = AUTO + '\n' + (bits.length ? bits.join('\n') : '不虐主、不写生离死别煽情、不靠金手指作弊；涉未成年人与违法赚钱一律不写。');
  }
  if (!st.theme) st.theme = AUTO + '\n结局美满、平安顺遂，付出有回响，相伴有反馈。';
  if (!st.notes) st.notes = AUTO + '导入时无未映射内容；后续灵感与待确认事项记在这里。';
  // 文风
  if (!draft.style.features) {
    draft.style.features = AUTO + '\n平淡叙事、温润幽默，语言干净，笑点来自反差和细节；章节短小，一章一件小事，结尾留余味。只学风格不抄原文。';
    if (!draft.style.authors) draft.style.authors = '（待确认）';
  }
  // 人物卡子字段 + 群像卡
  const groupDefs = [
    [/父母/, '父母（群像）', '家人', '家庭美满、关系好，是主角的托底；不懂他的生意但懂他，一顿饭一句话把气顺过来。'],
    [/大学同学/, '大学同学（群像）', '朋友', '最好交朋友的时期交的朋友，毕业散在各地，上海重逢、来访、群聊不断，贯穿全书。'],
    [/初高中同学|童年玩伴|华侨/, '初高中同学与童年玩伴（群像）', '朋友/海外线', '有人留学定居，有人是华侨后人继承遗产人脉，回乡探亲带海外渠道与见闻。'],
    [/邻居|同事/, '同事与邻居（群像）', '日常人气', '谋生地的一圈人，蹭饭、帮忙、鸡毛蒜皮，日常不缺人气。'],
    [/乡邻/, '乡邻（群像）', '乡土人气', '老家一圈人，赶集、红白喜事、家长里短。'],
  ];
  for (const [re, name, role, desc] of groupDefs)
    if (re.test(raw) && !st.characters.some(c => c.name === name))
      st.characters.push({ name, role, personality: AUTO + desc, motivation: '', relations: '', arc: '', scenePlan: '' });
  st.characters.forEach((c, idx) => {
    const blob = c.personality || '';
    if (!c.motivation) {
      const bits = pickLines(blob + '\n' + raw, idx === 0 ? ['平安就好', '期望', '不求', '想让', '顺顺利利'] : ['喜欢', '离不开', '只认', '挑食'], 2);
      c.motivation = bits.length ? bits.join('；') : (idx === 0 ? AUTO + '平安顺遂地过好自己的日子，付出有回响，相伴有反馈。' : AUTO + '陪在主角身边，过安稳日常。');
    }
    if (!c.relations) {
      const others = st.characters.filter(x => x !== c).map(x => x.name).slice(0, 4).join('、');
      c.relations = AUTO + (others ? `与${others}互为家人/朋友，日常相伴、互相托底。` : '与主角互为家人，日常相伴。');
    }
    if (!c.arc) {
      const bits = pickLines(raw, ['慢慢成仙', '人生轨迹', '定居', '创业', '长大', '岁月'], 2);
      c.arc = idx === 0 && bits.length ? bits.join('；') : AUTO + (idx === 0 ? '从童年到成仙/定居，日子照旧，心境越来越平静看淡。' : '样子与性子始终如一，陪主角走完一生又看着岁月往后。');
    }
    if (!c.scenePlan) c.scenePlan = AUTO + (idx === 0 ? '第1章实景登场；每卷至少一场做饭/钓鱼/与家人朋友的实景戏。' : '第1章实景登场；每3章内至少一次实景台词或动作，不做只有提及的数字人。');
    if (!c.personality) c.personality = AUTO + '性格待确认，先按温和厚道写，生成后回填。';
    if (!c.role) c.role = idx === 0 ? '主角' : '重要配角';
  });
  st.relations = buildRelationsFromText(raw, st.characters, st.relations);
  st.map = buildMapFromText(raw + '\n' + (st.factions || '') + '\n' + draft.outline.volumes.map(v => v.title + ' ' + (v.summary || '')).join('\n'), st.map);
  if (!st.folkRules && /聘猫|纳猫/.test(raw)) st.folkRules = pickLines(raw, ['聘猫','纳猫','聘礼'], 4).join('；') || '养猫按规矩聘猫：下聘礼（几条小鱼即可）、写纳猫契，聘完猫才住进家。';
  // 伏笔章号
  const volEnds = draft.outline.volumes.map(v => { const m = (v.chapterRange || '').match(/(\d+)\s*章?\s*$/); return m ? Number(m[1]) : null; }).filter(Boolean);
  draft.foreshadows.forEach((f, i) => {
    const m = String(f.desc).match(/第\s*(\d+)\s*章/);
    if (!f.plantedChapter) f.plantedChapter = Math.min(1 + i * 10, 100);
    if (!f.planChapter) f.planChapter = m ? Number(m[1]) : (volEnds.length ? volEnds[Math.min(i, volEnds.length - 1)] : 100 + i * 50);
  });
  if (!draft.foreshadows.length) {
    const bits = pickLines(raw, ['伏笔', '来历不明', '留白', '秘密'], 4);
    draft.foreshadows = (bits.length ? bits : ['主角身世/金手指来历留白，后期温和揭示']).map((d, i) => ({ desc: AUTO + d, plantedChapter: 1 + i * 10, planChapter: volEnds.length ? volEnds[Math.min(i, volEnds.length - 1)] : 100 + i * 50 }));
  }
  // 时间线：年份事件 + 分卷范围
  const timeline = [];
  for (const line of raw.split('\n')) {
    const t = cleanMd(line.replace(/^[-*\s]+/, ''));
    const ym = t.match(/(19|20)\d{2}/);
    if (ym && t.length >= 10 && t.length <= 160 && !timeline.some(x => x.event === t))
      timeline.push({ chapter: '', time: ym[0] + '年', event: t });
    if (timeline.length >= 12) break;
  }
  draft.outline.volumes.forEach(v => timeline.push({ chapter: v.chapterRange || '', time: v.title, event: (v.summary || '').replace(/\s+/g, ' ').slice(0, 80) }));
  draft.state.timeline = timeline;
  // 人物状态表
  const firstPlace = (st.factions.match(/资阳乡下|老家|乡下/) || ['老家'])[0];
  draft.state.characters = st.characters.slice(0, 8).map(c => ({
    name: c.name, location: firstPlace, level: c.role || '', relations: (c.relations || '').slice(0, 60), items: c.role === '主角' && /书页/.test(raw) ? '修仙书页（待确认）' : '—',
  }));
  // 前30章细纲种子：开篇方向 + 第一卷事件句轮换，每章细纲齐全不留空
  const vol1 = draft.outline.volumes[0];
  const beats = [];
  if (draft.opening) beats.push(cleanMd(draft.opening));
  for (const line of String(vol1?.summary || '').split('\n')) {
    const t = cleanMd(line.replace(/^[-*\d.、\s]+/, ''));
    if (t.length >= 12 && t.length <= 200 && !/章节范围|全文|不要|合法|治愈|逆袭|祖先|贯穿|定调|主题|风格|符合现代|赚钱方式|起承转合|流水账/.test(t)) beats.push(t);
  }
  for (const b of pickLines(raw, ['遇见', '做饭', '钓鱼', '赶集', '上学', '朋友', '父母'], 10)) if (!beats.includes(b)) beats.push(b);
  if (!beats.length) beats.push(draft.idea || '主角日常开场');
  const usedTitles = new Set();
  draft.chapterPlans = Array.from({ length: 30 }, (_, i) => {
    const beat = beats[i % beats.length];
    const cycle = Math.floor(i / beats.length);
    // 标题从本章事件句提炼具体章名（结合分卷事件/节奏），轮换到同一事件句时取不同分句，30 章互不重复
    const title = deriveChapterTitle(i === 0 && draft.opening ? cleanMd(draft.opening) : beat, i + 1, usedTitles, cycle,
      [vol1?.title, st.pacing].filter(Boolean).join('。'));
    return { num: i + 1, title, plan: {
      core: (i === 0 && draft.opening ? cleanMd(draft.opening) : `围绕「${beat.slice(0, 60)}」展开一件小事：${hero}的日常被这件小事轻轻推一下，付出有回响。`) + ' ' + AUTO,
      conflict: '小冲突：日常里的小麻烦或小误会，不虐主，当章化解或留到下章翻盘。' + AUTO,
      hook: '结尾留一点余味或小钩子，引出下一件小事。' + AUTO,
      activeChoice: `${hero}主动做一个小选择（搭把手/做顿饭/去钓鱼/坦白一句），不被推着走。`,
      storyTime: vol1 ? `${vol1.title}阶段` : '故事开端', countdown: '', location: (buildMapFromText(vol1?.title || '').places[0]?.name || ''), travel: '', cast: (draft.settings.characters||[]).slice(0,4).map(c=>c.name).filter(Boolean).join('、'),
    } };
  });
  // 填充率报告
  const cells = [
    ['创意', draft.idea], ['题材', draft.genre], ['背景世界', st.world], ['地图与势力', st.factions],
    ['力量体系', st.powerSystem], ['主线冲突', st.mainConflict], ['爽点节奏', st.pacing], ['主题定调', st.theme],
    ['避坑禁忌', st.taboos], ['民俗规矩', st.folkRules], ['结尾定调', st.ending], ['设定备注', st.notes], ['数值账本', st.ledger],
    ['禁用句式', st.bannedPhrases], ['文风', draft.style.features],
  ];
  const filled = cells.filter(([, v]) => v && String(v).trim()).length;
  draft.fillReport = { filled, total: cells.length, empty: cells.filter(([, v]) => !(v && String(v).trim())).map(([k]) => k),
    characters: st.characters.length, volumes: draft.outline.volumes.length, foreshadows: draft.foreshadows.length,
    timeline: draft.state.timeline.length, chapterPlans: draft.chapterPlans.length, mapPlaces: st.map?.places?.length || 0, mapRoutes: st.map?.routes?.length || 0, relationNodes: st.relations?.nodes?.length || 0, relationEdges: st.relations?.edges?.length || 0 };
}


// ---------- 继续生成下一批细纲种子（30章后依次推进到1000章） ----------
function volumeRange(v){ const m=String(v?.chapterRange||v?.summary||'').match(/第\s*(\d+)\s*[-–—~]\s*(\d+)\s*章/); return m?[Number(m[1]),Number(m[2])]:null; }
function volumeForChapter(project,num){
  const vols=project.outline?.volumes||[];
  for(const v of vols){ const r=volumeRange(v); if(r&&num>=r[0]&&num<=r[1]) return v; }
  // 无范围时按卷序均分1000章兜底
  if(vols.length){ const idx=Math.min(vols.length-1,Math.floor((num-1)/(1000/vols.length))); return vols[idx]; }
  return null;
}
function seedNextPlans(project,start,count){
  const vols=project.outline?.volumes||[];
  const hero=(project.settings?.characters||[]).find(c=>/主角/.test(c.role||''))?.name||(project.settings?.characters||[])[0]?.name||'主角';
  const used=new Set((project.chapters||[]).map(c=>String(c.title||'').trim()).filter(Boolean));
  const out=[];
  for(let num=start;num<start+count;num++){
    const vol=volumeForChapter(project,num);
    const beats=[];
    for(const line of String(vol?.summary||'').split('\n')){
      const t=cleanMd(line.replace(/^[-*\d.、\s]+/,''));
      if(t.length>=12&&t.length<=220&&!/章节范围|全文|不要|合法|治愈|逆袭|祖先|贯穿|定调|主题|风格|符合现代|赚钱方式|起承转合|流水账/.test(t)) beats.push(t);
    }
    if(!beats.length) beats.push(project.settings?.pacing||project.idea||'主角日常推进');
    const beat=beats[(num-1)%beats.length];
    const cycle=Math.floor((num-1)/beats.length);
    const title=deriveChapterTitle(beat,num,used,cycle,[vol?.title,project.settings?.pacing].filter(Boolean).join('。'));
    out.push({num,title,plan:{
      core:`围绕「${beat.slice(0,80)}」展开一件小事：${hero}在${vol?vol.title:'当前阶段'}里把日子往前推一步，付出有回响，人物关系与状态随之变化。`,
      conflict:'小冲突：日常里的小麻烦或小误会，不虐主，当章化解或留到下章翻盘，挫折有家人朋友托底。',
      hook:'结尾留一点余味或小钩子，引出下一件小事。',
      activeChoice:`${hero}主动做一个小选择（搭把手/做顿饭/去钓鱼/坦白一句），不被推着走。`,
      storyTime:vol?`${vol.title}阶段`:'故事推进中',countdown:'',location:(buildMapFromText(vol?.title||'').places[0]?.name||''),travel:'',cast:(project.settings?.characters||[]).slice(0,4).map(c=>c.name).filter(Boolean).join('、'),
    }});
  }
  return out;
}
function ensurePlans(id,nums){
  let project=loadProject(id); const missing=nums.filter(n=>!project.chapters.some(c=>c.num===n));
  if(!missing.length) return [];
  const start=Math.min(...missing), end=Math.max(...missing);
  // 只补缺失章（通常是尾部连续续产），标题与已有不重复
  const seeds=seedNextPlans(project,start,end-start+1).filter(x=>missing.includes(x.num));
  for(const x of seeds) upsertChapter(id,x.num,{title:x.title,plan:x.plan,status:'planned'});
  project=loadProject(id);
  updateProject(id,{outline:{...(project.outline||{}),chapters:project.chapters.map(c=>({num:c.num,title:c.title,core:c.plan?.core||'',conflict:c.plan?.conflict||'',hook:c.plan?.hook||''}))}});
  return seeds.map(x=>x.num);
}

function mergeImport(project, draft, selected) {
  // 追加合并：不覆盖已有内容；同名人物/同名分卷/同描述伏笔报冲突并跳过（内容进备注）
  const sel = k => !selected || selected.includes(k);
  const report = { added: [], conflicts: [], skipped: [] };
  const settings = { ...(project.settings || {}) };
  const appendText = (obj, key, val, label) => {
    if (!val || !String(val).trim()) return;
    const cur0 = typeof obj[key] === 'string' ? obj[key] : '';
    if (cur0.trim() && String(val).startsWith(AUTO)) { report.skipped.push(label + '（已有内容，自动补全稿不追加）'); return; }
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
    if (draft.settings?.map?.places?.length) {
      if (!settings.map?.places?.length) { settings.map = draft.settings.map; report.added.push(`地图（${draft.settings.map.places.length}地点/${draft.settings.map.routes.length}路线）`); }
      else report.skipped.push('地图（已有地图，不覆盖手改）');
    }
    if (draft.settings?.relations?.nodes?.length) {
      if (!settings.relations?.nodes?.length) { settings.relations = draft.settings.relations; report.added.push(`人物关系导图（${draft.settings.relations.nodes.length}人/${draft.settings.relations.edges.length}条关系）`); }
      else report.skipped.push('人物关系导图（已有，不覆盖手改）');
    }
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
    else if (draft.style.features.startsWith(AUTO)) report.skipped.push('文风档案（已有内容，自动补全稿不追加）');
    else if (!style.features.includes(draft.style.features.slice(0, 60))) { report.conflicts.push('文风档案已存在，未覆盖，导入内容已追加到设定备注'); appendText(settings, 'notes', `【导入文风】\n${draft.style.features}`, '设定备注'); }
  }
  if (sel('foreshadows') && draft.foreshadows?.length) {
    const state = { characters: [], foreshadows: [], timeline: [], ...(project.state || {}) };
    const realFore = draft.foreshadows.filter(f => !String(f.desc).startsWith(AUTO));
    if (realFore.length && state.foreshadows.some(x => String(x.desc).startsWith(AUTO))) {
      state.foreshadows = state.foreshadows.filter(x => !String(x.desc).startsWith(AUTO));
      report.added.push('清除自动占位伏笔');
    }
    for (const f of draft.foreshadows) {
      if (String(f.desc).startsWith(AUTO) && state.foreshadows.some(x => !String(x.desc).startsWith(AUTO))) { report.skipped.push('自动占位伏笔（已有真伏笔）'); continue; }
      if (state.foreshadows.some(x => x.desc === f.desc)) report.skipped.push('伏笔（已存在）');
      else { state.foreshadows.push(f); report.added.push('伏笔'); }
    }
    project.state = state;
  }
  if (sel('foreshadows') || sel('settings')) {
    const state = { characters: [], foreshadows: [], timeline: [], ...(project.state || {}) };
    for (const c of (draft.state?.characters || []))
      if (!state.characters.some(x => x.name === c.name)) { state.characters.push(c); report.added.push(`人物状态「${c.name}」`); }
    for (const t of (draft.state?.timeline || []))
      if (!state.timeline.some(x => x.event === t.event || (t.chapter && x.chapter === t.chapter && x.time === t.time))) { state.timeline.push(t); }
    if ((draft.state?.timeline || []).length) report.added.push('时间线');
    project.state = state;
  }
  project.chapterPlansToAdd = sel('outline') ? (draft.chapterPlans || []) : [];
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

function authUser(req) {
  // Nginx basic auth 通过 X-Auth-User 传入；本地桌面版无此头，按主账号处理
  const u = String(req.headers['x-auth-user'] || 'wanfeng').trim();
  return u || 'wanfeng';
}
const isGuest = req => authUser(req) !== 'wanfeng';
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  const p = url.pathname;
  try {
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      res.write(': connected\n\n'); sseClients.add(res); req.on('close', () => sseClients.delete(res)); return;
    }
    if (p === '/api/settings' && req.method === 'GET') {
      const cfg = getSettings();
      if (isGuest(req)) return json(res, 200, { baseUrl: cfg.baseUrl || '', apiKey: '', hasApiKey: !!cfg.apiKey, model: cfg.model || '', chapterModel: cfg.chapterModel || '', temperature: cfg.temperature ?? 0.8, readonly: true, user: authUser(req) });
      return json(res, 200, { ...cfg, readonly: false, user: authUser(req) });
    }
    if (p === '/api/settings' && req.method === 'POST') { if (isGuest(req)) return json(res, 403, { error: '权限不足：子账号只能使用已配置的 API，不能修改或复制密钥' }); saveSettings(await readBody(req)); return json(res, 200, { ok: true }); }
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
      const r = db.prepare('INSERT INTO projects(title, idea, genre, target_words, settings_json, outline_json, style_json, state_json, status, owner) VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(String(b.title || draft.title || '未命名作品').trim() || '未命名作品', draft.idea || '', draft.genre || '', Number(draft.target_words) || 2500,
          JSON.stringify(draft.settings || {}), JSON.stringify(draft.outline || {}), JSON.stringify(draft.style || {}),
          JSON.stringify({ characters: draft.state?.characters || [], foreshadows: draft.foreshadows || [], timeline: draft.state?.timeline || [] }),
          draft.outline?.volumes?.length ? 'outline' : 'setting', authUser(req));
      const newId = Number(r.lastInsertRowid);
      for (const cp of (draft.chapterPlans || [])) upsertChapter(newId, cp.num, { title: cp.title, plan: cp.plan, status: 'planned' });
      return json(res, 200, loadProject(newId));
    }
    if (p === '/api/projects' && req.method === 'GET') {
      const rows = db.prepare("SELECT id, owner, title, genre, status, updated_at, (SELECT COUNT(*) FROM chapters WHERE project_id = projects.id AND status = 'confirmed') AS done, (SELECT COALESCE(SUM(words),0) FROM chapters WHERE project_id = projects.id) AS words FROM projects ORDER BY updated_at DESC").all();
      return json(res, 200, rows);
    }
    if (p === '/api/projects' && req.method === 'POST') {
      const b = await readBody(req);
      const r = db.prepare('INSERT INTO projects(title, idea, genre, target_words, state_json, owner) VALUES(?,?,?,?,?,?)').run(b.title || '未命名作品', b.idea || '', b.genre || '', Number(b.target_words) || 2500, JSON.stringify(emptyState()), authUser(req));
      return json(res, 200, loadProject(Number(r.lastInsertRowid)));
    }
    // 路由：/api/projects/:id  或  /api/projects/:id/<action>  或  /api/projects/:id/gen/<kind>
    const mp = p.match(/^\/api\/projects\/(\d+)(?:\/([a-zA-Z_-]+(?:\/[a-zA-Z_]+)?))?$/);
    if (mp) {
      const id = Number(mp[1]), action = mp[2] || '';
      const ownerRow = db.prepare('SELECT owner FROM projects WHERE id = ?').get(id);
      if (!ownerRow) return json(res, 404, { error: '不存在' });
      const projOwner = ownerRow.owner || 'wanfeng';
      const readOnly = isGuest(req) && projOwner !== authUser(req);
      const isRead = (action === '' && req.method === 'GET') || action === 'export' || action === 'export-all' || action === 'check';
      if (readOnly && !isRead) return json(res, 403, { error: '不是您生成的作品，请勿改动' });
      if (action === '' && req.method === 'GET') { const pr = loadProject(id); return pr ? json(res, 200, pr) : json(res, 404, { error: '不存在' }); }
      if (action === '' && req.method === 'PUT') { const pr = updateProject(id, await readBody(req)); return pr ? json(res, 200, pr) : json(res, 404, { error: '不存在' }); }
      if (action === '' && req.method === 'DELETE') { db.prepare('DELETE FROM chapters WHERE project_id = ?').run(id); db.prepare('DELETE FROM projects WHERE id = ?').run(id); return json(res, 200, { ok: true }); }
      if (action === 'import' && req.method === 'POST') {
        const project = loadProject(id); if (!project) return json(res, 404, { error: '不存在' });
        const b = await readBody(req);
        const draft = b.draft || parseSynopsis(b.text || '');
        const report = mergeImport(project, draft, Array.isArray(b.selected) ? b.selected : null);
        updateProject(id, { idea: project.idea, genre: project.genre, settings: project.settings, outline: project.outline, style: project.style, state: project.state });
        for (const cp of (project.chapterPlansToAdd || [])) {
          const exist = project.chapters.find(c => c.num === cp.num);
          if (!exist) { upsertChapter(id, cp.num, { title: cp.title, plan: cp.plan, status: 'planned' }); report.added.push(`第${cp.num}章细纲`); }
          else if (planText(exist.plan).replace(/\s/g, '').length < PLAN_MIN_CHARS && !(exist.content || '').trim()) {
            upsertChapter(id, cp.num, { title: isPlaceholderTitle(exist.title) ? cp.title : (exist.title || cp.title), plan: cp.plan, status: exist.status }); report.added.push(`补全第${cp.num}章细纲`);
          }
          else if (isPlaceholderTitle(exist.title)) {
            upsertChapter(id, cp.num, { title: cp.title }); report.added.push(`补第${cp.num}章标题「${cp.title}」`);
          }
        }
        return json(res, 200, { project: loadProject(id), report });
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
        if (kind === 'plans_next') {
          const maxNum = project.chapters.length ? Math.max(...project.chapters.map(c => c.num)) : 0;
          const start = maxNum + 1;
          if (start > 1000) return json(res, 400, { error: '已到第1000章，全书细纲已齐' });
          const count = Math.min(30, Math.max(1, Number(b.count) || 30), 1001 - start);
          const added = ensurePlans(id, Array.from({length: count}, (_, i) => start + i));
          const pr = loadProject(id);
          return json(res, 200, { ok: true, added, start, end: start + count - 1, message: `已生成第${start}–${start + count - 1}章细纲`, project: pr });
        }
        if (kind === 'plans_batch') {
          // 一键补齐：待定名章节先按细纲提炼具体标题（不依赖模型），空细纲再调模型补
          const context = (project.outline?.volumes || []).map(v => `${v.title}。${v.summary || ''}`).join('\n');
          const titled = project.chapters.filter(c => !isUnifiedTitle(c.title));
          unifyChapterTitles(project.chapters, context, true);
          for (const c of titled) upsertChapter(id, c.num, { title: c.title });
          const empty = project.chapters.filter(c => planText(c.plan).replace(/\s/g,'').length < PLAN_MIN_CHARS && !(c.content||'').trim());
          const done = [];
          for (const c of empty.slice(0, Number(b.limit) || 30)) {
            const full = await GEN.chapterPlan(loadProject(id), c.num, ac.signal);
            const plan = parseJsonLoose(full);
            const used = new Set(loadProject(id).chapters.map(x => x.title).filter(t => t && !isPlaceholderTitle(t)));
            const title = normalizeTitleStyle(plan.title) || (isUnifiedTitle(c.title) ? c.title : deriveChapterTitle([plan.core, plan.conflict, plan.hook].filter(Boolean).join('。'), c.num, used, c.num - 1, context));
            upsertChapter(id, c.num, { plan, title, status: 'planned' });
            done.push(c.num);
          }
          return json(res, 200, { ok: true, filled: done, titlesFilled: titled.map(c => c.num), project: loadProject(id) });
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
          const byPara=new Map(); for(const p of problems){ if(!byPara.has(p.paragraph)) byPara.set(p.paragraph,{...p,msg:p.msg,suggest:p.suggest||''}); else { const e=byPara.get(p.paragraph); e.msg+='；'+p.msg; if(p.suggest) e.suggest=(e.suggest?e.suggest+'；':'')+p.suggest; } }
          for (const prob of byPara.values()) {
            const idx = prob.paragraph - 1;
            // 段落序号按非空段计，映射回原文行
            const nonEmpty = paras.map((t,i)=>[t,i]).filter(([t])=>t.trim().length>=12);
            const target = nonEmpty[idx]; if (!target) continue;
            const usr = `重写下面这段小说正文，解决检查问题：${prob.msg}。建议：${prob.suggest||'换句式与细节'}。保持情节信息与人物不变，不出现禁用句式：${bannedList(project).join('、')}。语言通俗日常、不书面不严肃，现代人说法。\n${checkPromptBlock(project, num)}\n只输出重写后的段落。\n\n原段落：${target[0]}`;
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
        if (kind === 'relations') { const relations = await GEN.relations(project, ac.signal, b.useModel !== false); const pr = updateProject(id, { settings: { ...(project.settings || {}), relations } }); return json(res, 200, { ok: true, relations, project: pr }); }
        if (kind === 'map') { const map = await GEN.map(project, ac.signal, b.useModel !== false); const pr = updateProject(id, { settings: { ...(project.settings || {}), map } }); return json(res, 200, { ok: true, map, project: pr }); }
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
        if (kind === 'setting') { const s = parseJsonLoose(full); if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('设定集生成结果不是对象，请重试'); s.relations = normalizeRelations(s.relations).nodes.length ? normalizeRelations(s.relations) : buildRelationsFromText([project.idea, JSON.stringify(s)].join('\n'), s.characters || project.settings?.characters || [], project.settings?.relations);
          s.map = normalizeMap(s.map).places.length ? normalizeMap(s.map) : buildMapFromText([project.idea, s.world, s.factions, (project.outline?.volumes||[]).map(v=>v.title+' '+(v.summary||'')).join('\n')].join('\n'), project.settings?.map); updateProject(id, { settings: s, status: 'setting' }); sendSse('done', { kind }); return json(res, 200, { ok: true, settings: s }); }
        if (kind === 'setting_item') { if (!['world','factions','powerSystem','mainConflict','pacing','theme','taboos','folkRules','ending','notes','ledger','bannedPhrases','characters','map','relations'].includes(b.key)) return json(res, 400, { error: '未知设定项' }); const v = parseJsonLoose(full, true); const s = { ...project.settings, [b.key]: b.key === 'map' ? normalizeMap(v) : b.key === 'relations' ? normalizeRelations(v) : v }; updateProject(id, { settings: s }); sendSse('done', { kind }); return json(res, 200, { ok: true, settings: s }); }
        if (kind === 'outline') { const o = parseJsonLoose(full); if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error('大纲生成结果不是对象，已保留原有分卷与细纲，请重试'); const report = applyOutline(id, o); sendSse('done', { kind, report }); return json(res, 200, { ok: true, report }); }
        if (kind === 'chapter_plan') { const plan = parseJsonLoose(full); if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('细纲生成结果不是对象，请重试'); const existCh = project.chapters.find(c => c.num === Number(b.num)); const usedT = new Set(project.chapters.map(x => x.title).filter(t => t && !isPlaceholderTitle(t))); const title = normalizeTitleStyle(plan.title) || (isUnifiedTitle(existCh?.title) ? existCh.title : deriveChapterTitle([plan.core, plan.conflict, plan.hook].filter(Boolean).join('。'), Number(b.num), usedT, Number(b.num) - 1)); upsertChapter(id, Number(b.num), { plan, title, status: 'planned' }); updateProject(id, { status: 'chapter' }); sendSse('done', { kind, num: b.num }); return json(res, 200, loadProject(id)); }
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
  const project = loadProject(id);
  if (!project) throw new Error('项目不存在');
  const genVolumes = (Array.isArray(outline.volumes) ? outline.volumes : [])
    .filter(v => v && typeof v === 'object' && String(v.title || v.summary || '').trim());
  const genChapters = (Array.isArray(outline.chapters) ? outline.chapters : [])
    .map(c => ({ ...c, num: Number(c?.num) }))
    .filter(c => Number.isInteger(c.num) && c.num >= 1 && String(c.core || c.event || c.conflict || c.hook || c.title || '').trim());
  const existingVolumes = Array.isArray(project.outline?.volumes) ? project.outline.volumes : [];
  const existingChapters = project.chapters || [];
  // 生成结果整体无效时不碰原数据（导入分卷/细纲种子原样保留）
  if (!genVolumes.length && !genChapters.length) {
    if (existingVolumes.length || existingChapters.length) throw new Error('大纲生成结果为空，已保留原有分卷与细纲，未做任何修改，请重试');
    throw new Error('大纲生成结果为空，请重试');
  }
  const normTitle = t => String(t || '').replace(/^第[一二三四五六七八九十百\d]+卷[：:、\s]*/, '').replace(/[\s：:，,。·\-—]/g, '');
  const report = { volumesBefore: existingVolumes.length, volumesAfter: 0, volumesPreserved: 0, volumesAdded: 0, chaptersBefore: existingChapters.length, chaptersAfter: 0, chaptersUpdated: 0, chaptersPreserved: 0, chaptersAdded: 0, titlesFilled: 0 };
  db.exec('BEGIN');
  try {
    // ---- 分卷：已有分卷只补全不覆盖不丢卷 ----
    let volumes;
    if (existingVolumes.length) {
      volumes = existingVolumes.map(v => ({ ...v }));
      const matched = new Set();
      for (const gv of genVolumes) {
        let idx = volumes.findIndex((v, i) => !matched.has(i) && normTitle(v.title) && normTitle(v.title) === normTitle(gv.title));
        if (idx < 0 && Number.isInteger(Number(gv.index)) && Number(gv.index) >= 1 && Number(gv.index) <= volumes.length && !matched.has(Number(gv.index) - 1)) idx = Number(gv.index) - 1;
        if (idx >= 0) {
          matched.add(idx);
          const cur = volumes[idx];
          const genSummary = String(gv.summary || '').trim();
          // 原摘要已详细则不覆盖；较短时把生成内容作为补全附上，卷名/章节范围始终保留原值
          if (genSummary && !(cur.summary || '').includes(genSummary) && (cur.summary || '').length < 600) {
            cur.summary = ((cur.summary || '').trim() ? (cur.summary || '').trim() + '\n【生成补全】' : '') + genSummary;
          }
          if (!cur.chapterRange && gv.chapterRange) cur.chapterRange = gv.chapterRange;
        } else if (String(gv.title || '').trim()) {
          volumes.push({ index: volumes.length + 1, title: String(gv.title).trim(), summary: String(gv.summary || ''), chapterRange: gv.chapterRange || '' });
          report.volumesAdded++;
        }
      }
      report.volumesPreserved = existingVolumes.length;
    } else {
      volumes = genVolumes.map((v, i) => ({ index: i + 1, title: String(v.title || `第${i + 1}卷`), summary: String(v.summary || ''), chapterRange: v.chapterRange || '' }));
      report.volumesAdded = volumes.length;
    }
    volumes.forEach((v, i) => v.index = i + 1);
    report.volumesAfter = volumes.length;

    // ---- 章节细纲：永不删除已有章节；生成完整才细化 planned 章，残缺只填空字段 ----
    // 标题：生成给的具体章名必须更新；生成没给/给占位名时按细纲提炼，绝不留待定名
    const byNum = new Map(existingChapters.map(c => [c.num, c]));
    const usedTitles = new Set(existingChapters.map(c => String(c.title || '').trim()).filter(t => isUnifiedTitle(t)));
    const volContext = volumes.map(v => `${v.title}。${v.summary || ''}`).join('\n');
    const concreteTitle = (gc, exist, genPlan) => {
      const genTitle = normalizeTitleStyle(gc?.title || '');
      if (genTitle && (!usedTitles.has(genTitle) || exist?.title === genTitle)) { usedTitles.add(genTitle); return genTitle; }
      if (exist && isUnifiedTitle(exist.title)) return exist.title;
      const text = [genPlan?.core, genPlan?.conflict, genPlan?.hook, exist?.plan?.core, exist?.plan?.conflict, exist?.plan?.hook].filter(Boolean).join('。');
      return deriveChapterTitle(text, gc.num, usedTitles, gc.num - 1, volContext);
    };
    const seenGen = new Set();
    for (const gc of genChapters) {
      if (seenGen.has(gc.num)) continue;
      seenGen.add(gc.num);
      const genPlan = { core: String(gc.core || gc.event || ''), conflict: String(gc.conflict || ''), hook: String(gc.hook || ''), cast: Array.isArray(gc.cast)?gc.cast.join('、'):String(gc.cast||gc.present||''), storyTime: String(gc.storyTime||gc.time||''), location: String(gc.location||gc.place||''), travel: String(gc.travel||'') };
      const genLen = (genPlan.core + genPlan.conflict + genPlan.hook).replace(/\s/g, '').length;
      const exist = byNum.get(gc.num);
      const title = concreteTitle(gc, exist, genPlan);
      if (exist && !isUnifiedTitle(exist.title)) report.titlesFilled++;
      if (!exist) {
        upsertChapter(id, gc.num, { title, plan: genPlan, status: 'planned' });
        report.chaptersAdded++;
      } else if (exist.status !== 'planned' || (exist.content || '').trim()) {
        // 已写正文/已确认：正文细纲不动，但标题统一为短句式风格
        if (!isUnifiedTitle(exist.title)) upsertChapter(id, gc.num, { title });
        report.chaptersPreserved++;
      } else if (genLen >= PLAN_MIN_CHARS && genPlan.core.trim() && genPlan.hook.trim()) {
        // 保留种子里的主动选择/故事时间等额外字段，只细化核心三项与标题
        upsertChapter(id, gc.num, { title, plan: { ...(exist.plan || {}), ...genPlan }, status: 'planned' });
        report.chaptersUpdated++;
      } else {
        const merged = { ...(exist.plan || {}) };
        let changed = false;
        for (const k of ['core', 'conflict', 'hook', 'cast', 'storyTime', 'location', 'travel']) if (!String(merged[k] || '').trim() && genPlan[k].trim()) { merged[k] = genPlan[k]; changed = true; }
        // 细纲残缺也必须更新标题，不能把待定名留下来
        upsertChapter(id, gc.num, { title, plan: merged, status: 'planned' });
        if (changed || title !== exist.title) report.chaptersUpdated++;
        else report.chaptersPreserved++;
      }
    }
    report.chaptersPreserved += existingChapters.filter(c => !seenGen.has(c.num)).length;
    // 生成没覆盖到的待定名章节一并补具体标题
    const leftover = loadProject(id).chapters.filter(c => !isUnifiedTitle(c.title));
    if (leftover.length) {
      const all = loadProject(id).chapters;
      report.titlesFilled += unifyChapterTitles(all, volContext, true);
      for (const c of all.filter(x => leftover.some(l => l.num === x.num))) upsertChapter(id, c.num, { title: c.title });
    }

    const after = loadProject(id);
    report.chaptersAfter = after.chapters.length;
    const outlineChapters = after.chapters.map(c => ({ num: c.num, title: c.title, core: c.plan?.core || '', conflict: c.plan?.conflict || '', hook: c.plan?.hook || '' }));
    updateProject(id, { outline: { ...(project.outline || {}), volumes, chapters: outlineChapters }, status: 'outline' });
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch { /* 无事务时忽略 */ }
    throw e;
  }
  report.message = `分卷 ${report.volumesBefore}→${report.volumesAfter} 卷（保留 ${report.volumesPreserved}、新增 ${report.volumesAdded}），细纲 ${report.chaptersBefore}→${report.chaptersAfter} 章（细化 ${report.chaptersUpdated}、保留 ${report.chaptersPreserved}、新增 ${report.chaptersAdded}），补具体标题 ${report.titlesFilled} 章`;
  return report;
}
server.listen(PORT, HOST, () => console.log(`AI 小说创作台已启动: http://${HOST}:${PORT}`));
