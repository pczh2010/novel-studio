/* AI 小说创作台 · 前端逻辑 */
'use strict';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const api = async (method, url, body) => {
  const isGen = url.includes('/gen/'); if (isGen) streaming = true;
  try { return await apiRaw(method, url, body); } finally { if (isGen) streaming = false; }
};
const apiRaw = async (method, url, body) => {
  const r = await fetch(url, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `${r.status}`);
  return j;
};
function toast(msg, err) {
  const d = document.createElement('div'); d.className = 'toast' + (err ? ' err' : ''); d.textContent = msg;
  $('#toastRoot').appendChild(d); setTimeout(() => d.remove(), err ? 5000 : 2500);
}
function modal(title, bodyHtml, buttons) {
  const bg = document.createElement('div'); bg.className = 'modal-bg';
  bg.innerHTML = `<div class="modal"><h2>${esc(title)}</h2><div class="modal-body">${bodyHtml}</div><div class="actions"></div></div>`;
  const act = $('.actions', bg);
  const close = () => bg.remove();
  (buttons || [{ label: '关闭' }]).forEach(b => { const btn = document.createElement('button'); btn.textContent = b.label; if (b.primary) btn.className = 'primary'; btn.onclick = () => (b.onClick ? b.onClick(bg, close) : close()); act.appendChild(btn); });
  bg.addEventListener('click', e => { if (e.target === bg) close(); });
  $('#modalRoot').appendChild(bg); return { el: bg, close };
}

// ---------- 全局状态 ----------
let project = null;
let stage = 'idea';
let currentNum = null;
let streaming = false;
let dirty = {};
function setProject(r) {
  const next = (r && r.project && typeof r.project === 'object') ? r.project : r;
  if (!next || typeof next !== 'object' || (next.ok === true && !next.id)) return project;
  const merged = { ...(project || {}), ...next };
  if (!Array.isArray(merged.chapters)) merged.chapters = Array.isArray(project?.chapters) ? project.chapters : [];
  merged.settings = merged.settings && typeof merged.settings === 'object' ? merged.settings : {};
  if (!Array.isArray(merged.settings.characters)) merged.settings.characters = [];
  merged.outline = merged.outline && typeof merged.outline === 'object' ? merged.outline : {};
  if (!Array.isArray(merged.outline.volumes)) merged.outline.volumes = [];
  merged.style = merged.style && typeof merged.style === 'object' ? merged.style : {};
  merged.state = merged.state && typeof merged.state === 'object' ? merged.state : {};
  if (!Array.isArray(merged.state.characters)) merged.state.characters = [];
  if (!Array.isArray(merged.state.timeline)) merged.state.timeline = [];
  merged.stageLocks = merged.stageLocks && typeof merged.stageLocks === 'object' ? merged.stageLocks : {};
  project = merged; return project;
}
const chaptersOf = () => (Array.isArray(project?.chapters) ? project.chapters : []);

// ---------- 视图切换 ----------
function showView(name) {
  $('#app').classList.toggle('list-mode', name === 'projects' || name === 'settings');
  $('#app').classList.toggle('settings-mode', false);
  ['viewProjects', 'viewSettings', 'viewProject'].forEach(v => $('#' + v).classList.toggle('hidden', v !== 'view' + name.replace(/^\w/, c => c.toUpperCase())));
  $('#right').classList.toggle('hidden', name !== 'project');
  $('#chapterList').classList.toggle('hidden', name !== 'project');
  $('#navProjects').classList.toggle('active', name !== 'settings');
  $('#navSettings').classList.toggle('active', name === 'settings');
}
$('#navProjects').onclick = () => { loadProjects(); showView('projects'); };
let settingsReadonly = false;
$('#navSettings').onclick = async () => { let s; try { s = await api('GET', '/api/settings'); } catch (e) { return toast('读取设置失败：' + e.message, true); } settingsReadonly = !!s.readonly; $('#setBaseUrl').value = s.baseUrl || ''; $('#setApiKey').value = s.apiKey || ''; $('#setApiKey').placeholder = settingsReadonly ? (s.hasApiKey ? '已配置（子账号不可见、不能复制）' : '未配置') : ''; $('#setModel').value = s.model || ''; $('#setChapterModel').value = s.chapterModel || ''; $('#setTemp').value = s.temperature ?? 0.8; ['#setBaseUrl','#setApiKey','#setModel','#setChapterModel','#setTemp'].forEach(sel => { $(sel).disabled = settingsReadonly; }); $('#btnSaveSettings').disabled = settingsReadonly; $('#testResult').textContent = settingsReadonly ? '子账号：可使用已配置的 API 生成，不能修改或复制密钥。主账号作品只读，自己建的作品可改。' : ''; showView('settings'); };
$('#btnBack').onclick = () => { loadProjects(); showView('projects'); };

// ---------- SSE 流式 ----------
const es = new EventSource('/api/events');
es.onopen = () => { $('#connStatus').textContent = '● 已连接'; };
es.onerror = () => { $('#connStatus').textContent = '○ 重连中'; };
es.addEventListener('start', e => { if (!streaming) return; $('#streamBox').classList.remove('hidden'); $('#streamBox').textContent = ''; });
es.addEventListener('delta', e => { if (!streaming) return; const d = JSON.parse(e.data); $('#streamBox').classList.remove('hidden'); $('#streamBox').textContent += d.text; $('#streamBox').scrollTop = $('#streamBox').scrollHeight; });
es.addEventListener('done', e => { $('#streamBox').classList.add('hidden'); });
es.addEventListener('warn', e => toast(JSON.parse(e.data).message, true));

// ---------- 项目列表 ----------
async function loadProjects() {
  let list;
  try { list = await api('GET', '/api/projects'); }
  catch (e) { $('#projectList').innerHTML = '<p class="muted">加载失败：' + esc(e.message) + '，请刷新重试。</p>'; return; }
  const root = $('#projectList'); root.innerHTML = '';
  if (!list.length) { root.innerHTML = '<p class="muted">还没有作品，点上方「新建作品」开始。</p>'; return; }
  for (const p of list) {
    const card = document.createElement('div'); card.className = 'project-card';
    card.innerHTML = `<h3>${esc(p.title)}</h3><div class="meta">${esc(p.genre || '未设题材')} · ${p.done} 章已确认 · ${p.words} 字 · ${esc((p.updated_at || '').slice(0, 16).replace('T', ' '))}</div>
      <div class="actions"><button class="primary small">打开</button><button class="small danger">删除</button></div>`;
    const [openBtn, delBtn] = $$('button', card);
    openBtn.onclick = () => openProject(p.id);
    delBtn.onclick = async () => { modal('删除作品', `确定删除《${esc(p.title)}》？所有章节将一并删除，不可恢复。`, [{ label: '取消' }, { label: '删除', primary: true, onClick: async (bg, close) => { try { await api('DELETE', '/api/projects/' + p.id); close(); loadProjects(); } catch (e) { toast('删除失败：' + e.message, true); } } }]); };
    root.appendChild(card);
  }
}
$('#btnNewProject').onclick = () => modal('新建作品', `
  <label>书名</label><input type="text" id="npTitle" placeholder="未命名作品">
  <label>题材偏好</label><input type="text" id="npGenre" placeholder="玄幻 / 都市 / 仙侠 / 悬疑 ...">
  <label>创意或梗概（可留空）</label><textarea id="npIdea" placeholder="一句话或一段话…"></textarea>
  <label>每章目标字数</label><input type="number" id="npWords" value="2500" min="1000" max="6000" step="100">`,
  [{ label: '取消' }, { label: '创建并进入', primary: true, onClick: async (bg, close) => {
    const body = { title: $('#npTitle', bg).value.trim() || '未命名作品', genre: $('#npGenre', bg).value.trim(), idea: $('#npIdea', bg).value.trim(), target_words: Number($('#npWords', bg).value) || 2500 };
    try { const p = await api('POST', '/api/projects', body); close(); openProject(p.id); } catch (e) { toast('创建失败：' + e.message, true); }
  } }]);

// ---------- 打开项目 ----------
async function openProject(id) {
  try {
    const prevId = project?.id;
    setProject(await api('GET', '/api/projects/' + id));
    if (prevId !== id) { stage = project.status && ['idea','setting','outline','chapter'].includes(project.status) ? project.status : 'idea'; currentNum = null; dirty = {}; }
    showView('project');
    renderAll();
  } catch (e) { toast('打开失败：' + e.message, true); }
}
function renderAll() {
  $('#projTitle').textContent = project.title;
  $('#btnExport').onclick = () => location.href = '/api/projects/' + project.id + '/export';
  $('#btnExportAll').onclick = () => location.href = '/api/projects/' + project.id + '/export-all';
  renderStageBar(); renderIdea(); renderSetting(); renderMap(); renderRelations(); renderStyle(); renderOutline(); renderChapterList(); renderRight(); renderState();
  if (currentNum && !chaptersOf().find(c => c.num === currentNum)) currentNum = null;
  if (!currentNum && chaptersOf().length) currentNum = chaptersOf()[0].num;
  const emptyHint = $('#chapterEmptyHint'); if (emptyHint) emptyHint.classList.toggle('hidden', chaptersOf().length > 0);
  if (currentNum) renderChapter(currentNum); else { $('#chapterEditor').classList.add('hidden'); }
  if (!chaptersOf().length) { $('#chapterEditor').classList.add('hidden'); }
}
function renderStageBar() {
  $$('#stageBar button').forEach(b => { const s = b.dataset.stage; b.classList.toggle('active', s === stage); const order = ['idea', 'setting', 'outline', 'chapter']; const po = ['idea', 'setting', 'outline', 'chapter'].indexOf(project.status); b.classList.toggle('done', order.indexOf(s) < po); });
  $$('.stage').forEach(el => el.classList.toggle('hidden', el.id !== 'stage-' + stage));
  if (stage === 'chapter') { $('#chapterEditor').classList.toggle('hidden', !currentNum); }
}
$$('#stageBar button').forEach(b => b.onclick = () => { stage = b.dataset.stage; renderStageBar(); if (stage === 'chapter' && !currentNum && chaptersOf().length) { currentNum = chaptersOf()[0].num; renderChapter(currentNum); } });

// ---------- 创意关 ----------
function renderIdea() {
  $('#ideaGenre').value = project.genre || ''; $('#ideaText').value = project.idea || ''; $('#ideaWords').value = project.target_words || 2500;
  $('#ideaCards').innerHTML = '';
}
$('#btnSaveIdea').onclick = async () => {
  try { setProject(await api('PUT', '/api/projects/' + project.id, { genre: $('#ideaGenre').value.trim(), idea: $('#ideaText').value.trim(), target_words: Number($('#ideaWords').value) || 2500 })); toast('已保存'); }
  catch (e) { toast('保存失败：' + e.message, true); }
};
$('#btnGenIdeas').onclick = async () => {
  const btn = $('#btnGenIdeas'); btn.disabled = true; btn.textContent = '生成中…';
  try {
    setProject(await api('PUT', '/api/projects/' + project.id, { genre: $('#ideaGenre').value.trim(), idea: $('#ideaText').value.trim(), target_words: Number($('#ideaWords').value) || 2500 }));
    const list = await api('POST', '/api/projects/' + project.id + '/gen/ideas', {});
    const root = $('#ideaCards'); root.innerHTML = '<div class="label" style="margin-top:14px">AI 给出的三个创意（点击选用）</div>';
    list.forEach(it => {
      const d = document.createElement('div'); d.className = 'idea-card';
      d.innerHTML = `<b>${esc(it.title)}</b><div class="muted" style="font-size:13px">${esc(it.summary)}</div>`;
      d.onclick = () => { $('#ideaText').value = (it.title ? it.title + '：' : '') + it.summary; toast('已填入，可继续编辑后保存'); };
      root.appendChild(d);
    });
  } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = '让 AI 给三个创意'; }
};

// ---------- 设定关 ----------
const SETTING_FIELDS = [
  ['world', '背景世界'], ['factions', '地图与势力'], ['powerSystem', '力量体系'],
  ['mainConflict', '主线冲突'], ['pacing', '爽点节奏规划'], ['theme', '主题定调'], ['taboos', '避坑禁忌'], ['folkRules', '民俗规矩与常识禁忌（一行一条，如：养猫按规矩聘猫，下聘礼写纳猫契，聘完才住进家；生成时自动带入并检查）'], ['ending', '结尾定调'], ['notes', '设定档案备注（导入的未映射内容在这里）'],
  ['ledger', '数值账本（换算规则，一行一条，如：好感增量 -> 爱意采集 x1）'], ['bannedPhrases', '禁用句式黑名单（一行一条，留空用预置套话表）'],
];
function renderSetting() {
  const s = project.settings || {};
  const root = $('#settingFields'); root.innerHTML = '';
  SETTING_FIELDS.forEach(([k, label]) => {
    const d = document.createElement('div'); d.className = 'field';
    const val = s[k] == null ? '' : (typeof s[k] === 'string' ? s[k] : JSON.stringify(s[k], null, 2));
    d.innerHTML = `<div class="label"><span>${label}</span><button class="small regen" data-key="${k}">↻ 重生成此项</button></div><textarea data-field="${k}">${esc(val)}</textarea>`;
    $('textarea', d).oninput = () => { dirty['setting.' + k] = true; };
    $('.regen', d).onclick = () => regenSettingItem(k);
    root.appendChild(d);
  });
  // 人物卡
  const wrap = document.createElement('div'); wrap.className = 'field';
  wrap.innerHTML = `<div class="label"><span>主要人物</span><button class="small regen" data-key="characters">↻ 重生成人物</button></div><div id="charCards"></div><button class="small" id="btnAddCharCard">+ 人物</button>`;
  root.appendChild(wrap);
  const cards = $('#charCards', wrap);
  (s.characters || []).forEach((c, i) => cards.appendChild(charCard(c, i)));
  $('.regen', wrap).onclick = () => regenSettingItem('characters');
  $('#btnAddCharCard', wrap).onclick = () => { const arr = [...(project.settings.characters || []), { name: '', role: '', personality: '', motivation: '', relations: '', arc: '', scenePlan: '' }]; project.settings.characters = arr; renderSetting(); };
  $('#settingLockBadge').classList.toggle('hidden', !project.stageLocks?.setting);
  $('#btnLockSetting').textContent = project.stageLocks?.setting ? '解除锁定' : '锁定设定';
}
function charCard(c, i) {
  const d = document.createElement('div'); d.className = 'char-card';
  d.innerHTML = `<div class="row"><input data-k="name" placeholder="姓名" value="${esc(c.name)}" style="max-width:120px"><input data-k="role" placeholder="角色" value="${esc(c.role)}" style="max-width:120px"><span class="spacer"></span><button class="small danger del">删除</button></div>
    <textarea data-k="personality" placeholder="性格（含缺陷）" style="margin-top:6px;min-height:70px">${esc(c.personality)}</textarea>
    <textarea data-k="motivation" placeholder="核心动机" style="margin-top:6px;min-height:44px">${esc(c.motivation)}</textarea>
    <textarea data-k="relations" placeholder="与其他人物的关系" style="margin-top:6px;min-height:44px">${esc(c.relations)}</textarea>
    <textarea data-k="arc" placeholder="人物成长弧线" style="margin-top:6px;min-height:44px">${esc(c.arc)}</textarea>
    <textarea data-k="scenePlan" placeholder="实景戏计划（如：第9章疗养院探望实景）" style="margin-top:6px;min-height:44px">${esc(c.scenePlan)}</textarea>`;
  $$('input, textarea', d).forEach(inp => inp.oninput = () => { project.settings.characters[i][inp.dataset.k] = inp.value; dirty['setting.characters'] = true; });
  $('.del', d).onclick = () => { project.settings.characters.splice(i, 1); renderSetting(); };
  return d;
}
async function regenSettingItem(key) {
  const btn = $('.regen[data-key="' + key + '"]'); btn.disabled = true;
  try {
    const r = await api('POST', '/api/projects/' + project.id + '/gen/setting_item', { key });
    setProject(await api('GET', '/api/projects/' + project.id)); renderSetting(); renderRight(); toast('已重生成');
  } catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
}
$('#btnGenSetting').onclick = async () => {
  const btn = $('#btnGenSetting'); btn.disabled = true; btn.textContent = '生成中…';
  try { await api('POST', '/api/projects/' + project.id + '/gen/setting', {}); setProject(await api('GET', '/api/projects/' + project.id)); renderSetting(); renderRight(); toast('设定集已生成'); }
  catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = '生成完整设定集'; }
};
$('#btnSaveSetting').onclick = async () => {
  // 收集文本域
  $$('#settingFields textarea[data-field]').forEach(t => project.settings[t.dataset.field] = t.value);
  try { setProject(await api('PUT', '/api/projects/' + project.id, { settings: project.settings })); }
  catch (e) { return toast('保存失败：' + e.message, true); }
  $('#settingSaved').textContent = '已保存 ' + new Date().toLocaleTimeString();
  renderRight(); Object.keys(dirty).filter(k => k.startsWith('setting.')).forEach(k => delete dirty[k]);
  if (project.outline?.chapters?.length) toast('设定已变更，建议检查大纲与已生成章节是否受影响', false);
};
$('#btnLockSetting').onclick = async () => { try { const v = !project.stageLocks?.setting; setProject(await api('PUT', '/api/projects/' + project.id, { stageLocks: { ...(project.stageLocks || {}), setting: v } })); renderSetting(); toast(v ? '设定已锁定' : '已解除锁定'); } catch (e) { toast(e.message, true); } };


// ---------- 地图（地点·距离·交通·耗时） ----------
function currentMap(){ project.settings = project.settings || {}; if(!project.settings.map || typeof project.settings.map!=='object') project.settings.map={places:[],routes:[],note:''}; if(!Array.isArray(project.settings.map.places)) project.settings.map.places=[]; if(!Array.isArray(project.settings.map.routes)) project.settings.map.routes=[]; return project.settings.map; }
function renderMap(){
  const map=currentMap();
  const tp=$('#mapPlaces'), tr=$('#mapRoutes'); if(!tp||!tr) return;
  tp.innerHTML=''; tr.innerHTML='';
  if(!map.places.length) tp.innerHTML='<tr><td colspan="4" class="muted">还没有地图，点「根据梗概生成地图」先定地点与行程。</td></tr>';
  map.places.forEach((pl,i)=>{
    const row=document.createElement('tr');
    row.innerHTML=`<td><input data-k="name" value="${esc(pl.name||'')}"></td><td><input data-k="type" value="${esc(pl.type||'')}" placeholder="老家/城市/求学地"></td><td><input data-k="note" value="${esc(pl.note||'')}"></td><td><button class="small danger">×</button></td>`;
    $$('input',row).forEach(inp=>inp.oninput=()=>{ pl[inp.dataset.k]=inp.value; });
    $('button',row).onclick=()=>{ map.places.splice(i,1); renderMap(); };
    tp.appendChild(row);
  });
  map.routes.forEach((r,i)=>{
    const opts=(r.options||[]).map(o=>`${o.mode}约${o.hours}小时`).join('，');
    const row=document.createElement('tr');
    row.innerHTML=`<td><input data-k="from" value="${esc(r.from||'')}"></td><td><input data-k="to" value="${esc(r.to||'')}"></td><td><input data-k="distanceKm" type="number" value="${r.distanceKm??''}"></td><td><input data-k="transport" value="${esc(r.transport||'')}" placeholder="步行/自行车/大巴/绿皮火车/高铁/飞机"></td><td><input data-k="hours" type="number" step="0.1" value="${r.hours??''}"></td><td><input data-k="era" value="${esc(r.era||'')}" title="${esc(opts)}">${opts?`<div class="muted" style="font-size:11px">${esc(opts)}</div>`:''}</td><td><button class="small danger">×</button></td>`;
    $$('input',row).forEach(inp=>inp.oninput=()=>{ r[inp.dataset.k]=(inp.dataset.k==='distanceKm'||inp.dataset.k==='hours')?Number(inp.value)||null:inp.value; });
    $('button',row).onclick=()=>{ map.routes.splice(i,1); renderMap(); };
    tr.appendChild(row);
  });
  const hint=$('#mapHint'); if(hint) hint.textContent=map.places.length?`${map.places.length}个地点 · ${map.routes.length}条路线`:'';
}
$('#btnGenMap') && ($('#btnGenMap').onclick=async()=>{
  const btn=$('#btnGenMap'); btn.disabled=true; btn.textContent='生成地图中…';
  try{ const r=await api('POST','/api/projects/'+project.id+'/gen/map',{}); setProject(r.project||await api('GET','/api/projects/'+project.id)); renderMap(); renderRight(); toast(`地图已生成：${r.map.places.length}个地点、${r.map.routes.length}条路线`); }
  catch(e){ toast(e.message,true); } finally{ btn.disabled=false; btn.textContent='根据梗概生成地图'; }
});
$('#btnAddPlace') && ($('#btnAddPlace').onclick=()=>{ currentMap().places.push({name:'',type:'',note:'',aliases:[]}); renderMap(); });
$('#btnAddRoute') && ($('#btnAddRoute').onclick=()=>{ const m=currentMap(); m.routes.push({from:m.places[0]?.name||'',to:m.places[1]?.name||'',distanceKm:null,transport:'大巴',hours:null,era:'',options:[]}); renderMap(); });
$('#btnSaveMap') && ($('#btnSaveMap').onclick=async()=>{
  try{ setProject(await api('PUT','/api/projects/'+project.id,{settings:project.settings})); renderMap(); toast('地图已保存'); }
  catch(e){ toast('保存失败：'+e.message,true); }
});


// ---------- 人物关系导图 ----------
function currentRelations(){ project.settings=project.settings||{}; if(!project.settings.relations||typeof project.settings.relations!=='object') project.settings.relations={nodes:[],edges:[],note:''}; if(!Array.isArray(project.settings.relations.nodes)) project.settings.relations.nodes=[]; if(!Array.isArray(project.settings.relations.edges)) project.settings.relations.edges=[]; return project.settings.relations; }
function renderRelations(){
  const g=currentRelations(); const tn=$('#relNodes'),te=$('#relEdges'),box=$('#relationsGraph'); if(!tn||!te||!box) return;
  tn.innerHTML=''; te.innerHTML='';
  if(!g.nodes.length){ tn.innerHTML='<tr><td colspan="5" class="muted">还没有关系导图，点「根据梗概生成关系导图」。</td></tr>'; box.innerHTML='<div class="muted">暂无导图</div>'; }
  else{
    const W=Math.max(640,g.nodes.length*70),H=340,cx=W/2,cy=H/2,R=Math.min(cx,cy)-70;
    const pos=new Map(g.nodes.map((n,i)=>{ const a=(i/g.nodes.length)*Math.PI*2-Math.PI/2; return [n.name,[cx+Math.cos(a)*R*1.35,cy+Math.sin(a)*R]]; }));
    const lines=g.edges.filter(e=>pos.has(e.from)&&pos.has(e.to)).map(e=>{ const [x1,y1]=pos.get(e.from),[x2,y2]=pos.get(e.to); return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="#b9a7c9" stroke-width="1.5"/><text x="${(x1+x2)/2}" y="${(y1+y2)/2-3}" font-size="11" fill="#7a6a8a" text-anchor="middle">${esc(e.label||'')}</text>`; }).join('');
    const circles=g.nodes.map(n=>{ const [x,y]=pos.get(n.name); return `<circle cx="${x}" cy="${y}" r="26" fill="#f3eef9" stroke="#8a6fb8"/><text x="${x}" y="${y+4}" font-size="12" text-anchor="middle" fill="#333">${esc(n.name.slice(0,6))}</text>`; }).join('');
    box.innerHTML=`<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${lines}${circles}</svg>`;
  }
  g.nodes.forEach((n,i)=>{
    const row=document.createElement('tr');
    row.innerHTML=`<td><input data-k="name" value="${esc(n.name||'')}"></td><td><input data-k="role" value="${esc(n.role||'')}"></td><td><input data-k="group" value="${esc(n.group||'')}" placeholder="家人/同学朋友/邻里玩伴"></td><td><input data-k="note" value="${esc(n.note||'')}"></td><td><button class="small danger">×</button></td>`;
    $$('input',row).forEach(inp=>inp.oninput=()=>{ n[inp.dataset.k]=inp.value; });
    $('button',row).onclick=()=>{ g.nodes.splice(i,1); renderRelations(); };
    tn.appendChild(row);
  });
  g.edges.forEach((e,i)=>{
    const row=document.createElement('tr');
    row.innerHTML=`<td><input data-k="from" value="${esc(e.from||'')}"></td><td><input data-k="to" value="${esc(e.to||'')}"></td><td><input data-k="label" value="${esc(e.label||'')}"></td><td><input data-k="contact" value="${esc(e.contact||'')}"></td><td><input data-k="note" value="${esc(e.note||'')}"></td><td><button class="small danger">×</button></td>`;
    $$('input',row).forEach(inp=>inp.oninput=()=>{ e[inp.dataset.k]=inp.value; });
    $('button',row).onclick=()=>{ g.edges.splice(i,1); renderRelations(); };
    te.appendChild(row);
  });
  const hint=$('#relationsHint'); if(hint) hint.textContent=g.nodes.length?`${g.nodes.length}人 · ${g.edges.length}条关系`:'';
}
$('#btnGenRelations') && ($('#btnGenRelations').onclick=async()=>{
  const btn=$('#btnGenRelations'); btn.disabled=true; btn.textContent='生成关系导图中…';
  try{ const r=await api('POST','/api/projects/'+project.id+'/gen/relations',{}); setProject(r.project||await api('GET','/api/projects/'+project.id)); renderRelations(); toast(`关系导图已生成：${r.relations.nodes.length}人、${r.relations.edges.length}条关系`); }
  catch(e){ toast(e.message,true); } finally{ btn.disabled=false; btn.textContent='根据梗概生成关系导图'; }
});
$('#btnAddRelNode') && ($('#btnAddRelNode').onclick=()=>{ currentRelations().nodes.push({name:'',role:'',group:'',note:''}); renderRelations(); });
$('#btnAddRelEdge') && ($('#btnAddRelEdge').onclick=()=>{ const g=currentRelations(); g.edges.push({from:g.nodes[0]?.name||'',to:g.nodes[1]?.name||'',type:'相识',label:'相识',contact:'保持联系',era:'',note:''}); renderRelations(); });
$('#btnSaveRelations') && ($('#btnSaveRelations').onclick=async()=>{
  try{ setProject(await api('PUT','/api/projects/'+project.id,{settings:project.settings})); renderRelations(); toast('关系导图已保存'); }
  catch(e){ toast('保存失败：'+e.message,true); }
});

// ---------- 文风 ----------
function renderStyle() {
  const st = project.style || {};
  if (st.authors && !$('#styleAuthors').value) $('#styleAuthors').value = st.authors;
  $('#styleResult').innerHTML = st.features ? `<div class="label">来源：${esc(st.authors || '')}</div><pre style="white-space:pre-wrap;font-family:inherit;font-size:13px">${esc(st.features)}</pre>` : '尚未生成文风档案。';
  $('#rightStyle').innerHTML = st.features ? `<b>${esc(st.authors || '样本')}</b><div class="muted" style="font-size:12px">${esc(st.features.slice(0, 160))}…</div>` : '<div class="empty">未设置</div>';
}
async function genStyle(body) {
  try { setProject(await api('POST', '/api/projects/' + project.id + '/gen/style', body)); renderStyle(); toast('文风档案已生成'); }
  catch (e) { toast(e.message, true); }
}
$('#btnStyleAuthor').onclick = () => { const a = $('#styleAuthors').value.trim(); if (!a) return toast('请输入作者名', true); genStyle({ mode: 'author', authors: a }); };
$('#btnStyleSample').onclick = () => { const s = $('#styleSample').value.trim(); if (s.length < 200) return toast('样本太短，建议 1000 字以上', true); genStyle({ mode: 'sample', sample: s }); };
$('#btnStyleClear').onclick = async () => { setProject(await api('PUT', '/api/projects/' + project.id, { style: {} })); renderStyle(); toast('已清除'); };

// ---------- 大纲关 ----------
function renderOutline() { refreshNextButtons();
  const o = project.outline || {};
  const vl = $('#volumeList'); vl.innerHTML = '';
  if (!(o.volumes || []).length) { vl.innerHTML = '<p class="muted">尚未生成大纲。</p>'; }
  (o.volumes || []).forEach(v => { const d = document.createElement('div'); d.className = 'card'; d.style.border = '1px solid var(--line)'; d.style.padding = '10px'; d.style.marginBottom = '8px'; d.style.borderRadius = '8px'; d.innerHTML = `<b>第 ${esc(v.index)} 卷 ${esc(v.title)}</b><div style="font-size:13px;white-space:pre-wrap">${esc(v.summary)}</div>`; vl.appendChild(d); });
  const pl = $('#planList'); pl.innerHTML = '';
  if (!chaptersOf().length) { pl.innerHTML = '<p class="muted">尚未生成细纲。</p>'; return; }
  chaptersOf().forEach(c => {
    const row = document.createElement('div'); row.className = 'chapter-item';
    const planLen=[c.plan?.core,c.plan?.conflict,c.plan?.hook].filter(Boolean).join('').replace(/\s/g,'').length; row.innerHTML = `<span class="num">${c.num}</span><span class="t">${esc(c.title || '（未命名）')}${planLen<60?' <b style="color:#c0392b">细纲不足</b>':''}</span><span class="st ${c.status}">${{ planned: '细纲', draft: '草稿', confirmed: '已确认' }[c.status] || c.status}</span>`;
    row.onclick = () => { if (dirty.chapter && c.num !== currentNum && !confirm('当前章节有未保存修改，切换将丢失。确定切换？')) return; stage = 'chapter'; currentNum = c.num; renderStageBar(); renderChapter(c.num); };
    pl.appendChild(row);
  });
}
$('#btnBatchPlans') && ($('#btnBatchPlans').onclick = async () => {
  const btn = $('#btnBatchPlans'); btn.disabled = true; btn.textContent = '批量补细纲中…';
  try { const r = await api('POST', '/api/projects/' + project.id + '/gen/plans_batch', {}); setProject(r); renderOutline(); renderChapterList(); toast('已补细纲草稿：第' + (r.filled.join('、') || '无') + '；补具体标题 ' + ((r.titlesFilled || []).length) + ' 章'); }
  catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = '一键补齐细纲与标题'; }
});
$('#btnGenOutline').onclick = async () => {
  if (!project.settings || !Object.keys(project.settings).length) return toast('请先生成设定集', true);
  const btn = $('#btnGenOutline'); btn.disabled = true; btn.textContent = '生成中…';
  try { const r = await api('POST', '/api/projects/' + project.id + '/gen/outline', {}); setProject(await api('GET', '/api/projects/' + project.id)); renderOutline(); renderChapterList(); toast('大纲已生成/补全' + (r.report?.message ? '：' + r.report.message : '')); }
  catch (e) { try { setProject(await api('GET', '/api/projects/' + project.id)); renderOutline(); renderChapterList(); } catch { /* 刷新失败保留原显示 */ } toast(e.message, true); } finally { btn.disabled = false; btn.textContent = '生成分卷大纲 + 前 30 章细纲'; }
};


// 继续生成下一批细纲（30→60→…→1000）
function nextRange(){ const max=chaptersOf().length?Math.max(...chaptersOf().map(c=>c.num)):0; const start=max+1; return {max,start,end:Math.min(1000,start+29)}; }
function refreshNextButtons(){
  const {max,start,end}=nextRange();
  const label=max>=1000?'已到第1000章':`继续生成下一批细纲（${start}–${end}章）`;
  ['btnNextPlans','btnNextPlans2','btnNextPlans3'].forEach(id=>{ const b=document.getElementById(id); if(b){ b.textContent=label; b.disabled=max>=1000; } });
  const hint=document.getElementById('nextPlansHint'); if(hint) hint.textContent=max?`现有${max}章，后面依次推进到1000章`:'';
}
async function genNextPlans(){
  const {start,end}=nextRange(); if(start>1000) return toast('已到第1000章',true);
  const btns=['btnNextPlans','btnNextPlans2','btnNextPlans3'].map(id=>document.getElementById(id)).filter(Boolean);
  btns.forEach(b=>{b.disabled=true;b.textContent='生成细纲中…';});
  try{
    const r=await api('POST','/api/projects/'+project.id+'/gen/plans_next',{count:30});
    setProject(r.project||await api('GET','/api/projects/'+project.id));
    renderOutline(); renderChapterList(); refreshNextButtons();
    currentNum=r.start||start; stage='chapter'; renderStageBar(); renderChapter(currentNum);
    toast(r.message||`已生成第${start}–${end}章细纲`);
  }catch(e){ toast(e.message,true); refreshNextButtons(); }
}
['btnNextPlans','btnNextPlans2','btnNextPlans3'].forEach(id=>{ const b=document.getElementById(id); if(b) b.onclick=genNextPlans; });

// ---------- 章节关 ----------
function renderChapterList() { refreshNextButtons();
  const root = $('#chapterList'); root.innerHTML = '';
  if (!chaptersOf().length) { root.innerHTML = '<p class="muted" style="padding:8px">生成大纲后出现章节</p>'; return; }
  chaptersOf().forEach(c => {
    const d = document.createElement('div'); d.className = 'chapter-item' + (c.num === currentNum ? ' active' : '');
    d.innerHTML = `<span class="num">${c.num}</span><span class="t">${esc(c.title || '（未命名）')}</span><span class="st ${c.status}">${{ planned: '○', draft: '✎', confirmed: '✓' }[c.status] || ''}</span>`;
    d.onclick = () => { if (dirty.chapter && c.num !== currentNum && !confirm('当前章节有未保存修改，切换将丢失。确定切换？')) return; currentNum = c.num; stage = 'chapter'; renderStageBar(); renderChapter(c.num); };
    root.appendChild(d);
  });
}
function renderChapter(num) {
  const c = chaptersOf().find(x => x.num === num); if (!c) return;
  $('#chapterEditor').classList.remove('hidden');
  $('#chNum').textContent = '第 ' + c.num + ' 章'; $('#chTitle').value = c.title || '';
  $('#chCore').value = c.plan?.core || ''; $('#chConflict').value = c.plan?.conflict || ''; $('#chHook').value = c.plan?.hook || '';
  const plan=c.plan&&typeof c.plan==='object'?c.plan:{}; if($('#chActive'))$('#chActive').value=plan.activeChoice||''; if($('#chStoryTime'))$('#chStoryTime').value=plan.storyTime||''; if($('#chCountdown'))$('#chCountdown').value=plan.countdown||''; if($('#chLocation'))$('#chLocation').value=plan.location||''; if($('#chTravel'))$('#chTravel').value=plan.travel||'';
  $('#chContent').value = c.content || ''; $('#chWords').textContent = countWords(c.content) + ' 字';
  $('#chStatus').textContent = { planned: '细纲', draft: '草稿', confirmed: '已确认' }[c.status] || c.status;
  $('#chStatus').className = 'badge ' + (c.status === 'confirmed' ? 'ok' : c.status === 'draft' ? 'warn' : '');
  $('#btnConfirm').disabled = c.status === 'confirmed' || !c.content;
  $('#btnConfirm').textContent = c.status === 'confirmed' ? '✓ 已确认' : '确认本章 →';
  renderChapterList();
}
const countWords = s => (s || '').replace(/\s/g, '').length;
$('#chTitle').oninput = $('#chContent').oninput = () => { dirty.chapter = true; $('#chWords').textContent = countWords($('#chContent').value) + ' 字'; };
['#chCore', '#chConflict', '#chHook'].forEach(sel => $(sel).oninput = () => { dirty.chapter = true; });
$('#btnSaveChapter').onclick = async () => {
  if (!currentNum) return;
  const body = { num: currentNum, title: $('#chTitle').value.trim(), plan: { ...(chaptersOf().find(x=>x.num===currentNum)?.plan||{}), core: $('#chCore').value, conflict: $('#chConflict').value, hook: $('#chHook').value, activeChoice: $('#chActive')?.value||'', storyTime: $('#chStoryTime')?.value||'', countdown: $('#chCountdown')?.value||'', location: $('#chLocation')?.value||'', travel: $('#chTravel')?.value||'' }, content: $('#chContent').value };
  try { setProject(await api('PUT', '/api/projects/' + project.id + '/chapters', body)); } catch (e) { return toast('保存失败：' + e.message, true); }
  dirty.chapter = false; renderChapter(currentNum); renderChapterList(); toast('已保存');
};
$('#btnGenPlan').onclick = async () => {
  if (!currentNum) return;
  const btn = $('#btnGenPlan'); btn.disabled = true;
  try { setProject(await api('POST', '/api/projects/' + project.id + '/gen/chapter_plan', { num: currentNum })); renderChapter(currentNum); toast('细纲已生成'); }
  catch (e) { toast(e.message, true); } finally { btn.disabled = false; }
};
$('#btnGenChapter').onclick = () => {
  const c = chaptersOf().find(x => x.num === currentNum);
  if (c && (c.content || '').trim()) modal('生成本章', '本章已有正文，生成将覆盖。确定？', [{ label: '取消' }, { label: '覆盖生成', primary: true, onClick: (bg, close) => { close(); generateChapter('write'); } }]);
  else generateChapter('write');
};
$('#btnRewrite').onclick = () => modal('重写本章', '将覆盖当前正文（细纲保留）。确定？', [{ label: '取消' }, { label: '重写', primary: true, onClick: (bg, close) => { close(); generateChapter('write'); } }]);
$('#btnAppend').onclick = () => generateChapter('append');
async function generateChapter(mode) {
  if (!currentNum) return;
  const btn = $('#btnGenChapter'); btn.disabled = true; btn.textContent = '写作中…';
  ['btnRewrite','btnAppend','btnBatch10','btnGenPlan','btnConfirm'].forEach(id => { const b = $('#'+id); if (b) b.disabled = true; });
  $('#streamBox').classList.remove('hidden'); $('#streamBox').textContent = '';
  try {
    await saveChapterSilent();
    if (mode === 'append') {
      // 续写：把当前正文末尾作为上文，由后端按「续写模式」生成
      const r = await api('POST', '/api/projects/' + project.id + '/gen/chapter', { num: currentNum, mode: 'append' });
      setProject(r);
    } else {
      setProject(await api('POST', '/api/projects/' + project.id + '/gen/chapter', { num: currentNum }));
    }
    dirty.chapter = false; renderChapter(currentNum); renderChapterList(); toast('正文已生成，请审阅后确认');
  } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = '生成本章'; ['btnRewrite','btnAppend','btnBatch10','btnGenPlan'].forEach(id => { const b = $('#'+id); if (b) b.disabled = false; }); if (currentNum) renderChapter(currentNum); $('#streamBox').classList.add('hidden'); }
}
async function saveChapterSilent() {
  const body = { num: currentNum, title: $('#chTitle').value.trim(), plan: { ...(chaptersOf().find(x=>x.num===currentNum)?.plan||{}), core: $('#chCore').value, conflict: $('#chConflict').value, hook: $('#chHook').value, activeChoice: $('#chActive')?.value||'', storyTime: $('#chStoryTime')?.value||'', countdown: $('#chCountdown')?.value||'', location: $('#chLocation')?.value||'', travel: $('#chTravel')?.value||'' }, content: $('#chContent').value };
  setProject(await api('PUT', '/api/projects/' + project.id + '/chapters', body)); dirty.chapter = false;
}
$('#btnConfirm').onclick = async () => {
  if (!currentNum) return;
  const btn = $('#btnConfirm'); btn.disabled = true;
  try {
    await saveChapterSilent();
    setProject(await api('POST', '/api/projects/' + project.id + '/confirm', { num: currentNum }));
    const stateOk = project.stateUpdated !== false;
    renderChapter(currentNum); renderChapterList(); renderRight(); renderState();
    toast(stateOk ? '已确认，人物状态与伏笔已更新' : '已确认，但状态更新失败：' + (project.stateError || '请检查模型设置'), !stateOk);
    // 自动跳到下一章
    const next = chaptersOf().find(c => c.num === currentNum + 1);
    if (next) { currentNum = next.num; renderChapter(currentNum); }
  } catch (e) { toast(e.message, true); } finally { if (currentNum) renderChapter(currentNum); }
};

// ---------- 质量检查 / 批量生成 ----------
function renderCheck(r){
  const box=$('#checkResult'); if(!box) return;
  if(!r || !r.issues?.length){ box.innerHTML='<b style="color:green">✓ 检查通过，无问题</b>'; return; }
  const icon={error:'🔴',warn:'🟡',info:'ℹ️'}; const head=r.summary?`<div style="margin-bottom:6px"><b>结论：${esc(r.summary.verdict)}</b>（错误${r.summary.error} 警告${r.summary.warn} 提示${r.summary.info}）</div>`:'';
  box.innerHTML = head + r.issues.map(i=>`<div style="margin:4px 0">${icon[i.level]||''} <b>${esc(i.type)}</b> ${esc(i.msg)}${i.suggest?' <span class="muted">建议：'+esc(i.suggest)+'</span>':''}</div>`).join('')
    + (r.charStats? '<div class="muted" style="margin-top:8px">出场统计：'+r.charStats.map(s=>`${esc(s.name)} 提及${s.mentions}次/最后实景第${s.lastScene||'—'}章`).join('；')+'</div>':'');
}
$('#btnCheck') && ($('#btnCheck').onclick = async () => {
  try { await saveChapterSilent(); renderCheck(await api('POST','/api/projects/'+project.id+'/check',{})); toast('检查完成'); }
  catch(e){ toast(e.message,true); }
});
$('#btnBatch10') && ($('#btnBatch10').onclick = async () => {
  if(!currentNum) return;
  const btn=$('#btnBatch10'); btn.disabled=true; btn.textContent='批量生成10章中…';
  try { await saveChapterSilent(); setProject(await api('POST','/api/projects/'+project.id+'/gen/chapter_batch',{start:currentNum,count:10}));
    renderChapter(currentNum); renderChapterList(); renderCheck(project.check); toast('10章已生成，一致性检查报告见下方'); }
  catch(e){ toast(e.message,true); } finally { btn.disabled=false; btn.textContent='一次生成10章'; }
});

$('#btnRewriteParas') && ($('#btnRewriteParas').onclick = async () => {
  if(!currentNum) return; const btn=$('#btnRewriteParas'); btn.disabled=true; btn.textContent='按报告重写中…';
  try { await saveChapterSilent(); setProject(await api('POST','/api/projects/'+project.id+'/gen/rewrite_paragraphs',{num:currentNum}));
    if(project.message) toast(project.message); renderChapter(currentNum); renderCheck(project.check); }
  catch(e){ toast(e.message,true); } finally { btn.disabled=false; btn.textContent='一键重写问题段落'; }
});

// ---------- 右侧：设定摘要 / 状态 ----------
function renderRight() {
  const s = project.settings || {};
  const parts = [];
  if (s.world) parts.push(`<b>世界</b><div class="muted" style="font-size:12px">${esc(String(s.world).slice(0, 140))}…</div>`);
  if (s.mainConflict) parts.push(`<b>主线</b><div class="muted" style="font-size:12px">${esc(String(s.mainConflict).slice(0, 140))}…</div>`);
  if (s.pacing) parts.push(`<b>节奏</b><div class="muted" style="font-size:12px">${esc(String(s.pacing).slice(0, 120))}…</div>`);
  if (s.theme) parts.push(`<b>主题</b><div class="muted" style="font-size:12px">${esc(String(s.theme).slice(0, 120))}…</div>`);
  $('#rightSetting').innerHTML = parts.length ? parts.join('<div style="height:6px"></div>') : '<div class="empty">尚未生成设定</div>';
  const fs = (project.state?.foreshadows || []).map(f => `<b>${esc(f.desc)}</b> <span class="muted">埋 ${f.plantedChapter ?? '?'}${f.resolved ? ' · 已收' : ''}</span>`).join('<br>');
  $('#rightForeshadows').innerHTML = fs || '<div class="empty">暂无</div>';
}
function renderState() {
  const st = project.state || { characters: [], foreshadows: [], timeline: [] };
  project.state = st;
  const tb = $('#stateChars'); tb.innerHTML = '';
  st.characters.forEach((c, i) => tb.appendChild(stateRow(c, i, ['name', 'location', 'level', 'relations', 'items'], st.characters)));
  const tf = $('#stateFore'); tf.innerHTML = '';
  st.foreshadows.forEach((f, i) => tf.appendChild(stateRow(f, i, ['desc', 'plantedChapter', 'planChapter'], st.foreshadows)));
  const tt = $('#stateTime'); tt.innerHTML = '';
  st.timeline.forEach((t, i) => tt.appendChild(stateRow(t, i, ['chapter', 'time', 'event'], st.timeline)));
  // 右栏精简摘要
  const brief = [];
  st.characters.forEach(c => brief.push(`<b>${esc(c.name || '（未命名）')}</b> <span class="muted">${esc([c.location, c.level].filter(Boolean).join(' · '))}</span>${c.items ? `<div class="muted" style="font-size:12px">持有：${esc(c.items)}</div>` : ''}`));
  $('#rightStateBrief').innerHTML = brief.length ? brief.join('<div style="height:6px"></div>') : '<div class="empty">确认章节后自动更新</div>';
}
function stateRow(obj, i, cols, arr) {
  const tr = document.createElement('tr');
  cols.forEach(k => { const td = document.createElement('td'); const inp = document.createElement('input'); inp.value = obj[k] ?? ''; inp.oninput = () => { obj[k] = inp.value; }; td.appendChild(inp); tr.appendChild(td); });
  const td = document.createElement('td'); const del = document.createElement('button'); del.className = 'small danger'; del.textContent = '×'; del.onclick = () => { arr.splice(i, 1); renderState(); }; td.appendChild(del); tr.appendChild(td);
  return tr;
}
$('#btnAddChar').onclick = () => { project.state.characters.push({ name: '', location: '', level: '', relations: '', items: '' }); renderState(); };
$('#btnAddFore').onclick = () => { project.state.foreshadows.push({ desc: '', plantedChapter: currentNum || 1, planChapter: '' }); renderState(); };
$('#btnAddTime').onclick = () => { project.state.timeline.push({ chapter: currentNum || 1, time: '', event: '' }); renderState(); };
$('#btnSaveState').onclick = async () => { try { setProject(await api('PUT', '/api/projects/' + project.id, { state: project.state })); toast('状态已保存'); renderRight(); } catch (e) { toast('保存失败：' + e.message, true); } };

// ---------- 设置 ----------
$('#btnSaveSettings').onclick = async () => {
  try { await api('POST', '/api/settings', { baseUrl: $('#setBaseUrl').value.trim(), apiKey: $('#setApiKey').value.trim(), model: $('#setModel').value.trim(), chapterModel: $('#setChapterModel').value.trim(), temperature: $('#setTemp').value === '' ? 0.8 : Number($('#setTemp').value) });
  toast('设置已保存'); } catch (e) { toast('保存失败：' + e.message, true); }
};
$('#btnTestSettings').onclick = async () => {
  if (!settingsReadonly) await $('#btnSaveSettings').onclick();
  $('#testResult').textContent = '测试中…';
  try { const r = await api('POST', '/api/test', {}); $('#testResult').textContent = r.ok ? '✓ 连接成功：' + r.model : '✗ ' + (r.error || ''); }
  catch (e) { $('#testResult').textContent = '✗ ' + e.message; }
};

// ---------- 梗概导入 ----------
function openImport(mode) {
  // mode: 'new' 新建项目 | 'append' 追加到当前项目
  const title = mode === 'new' ? '导入梗概新建作品' : `导入梗概到《${project.title}》（追加，不覆盖）`;
  const { el, close } = modal(title, `
    <label>上传文件（.md / .txt，可多选，多个文件会合并解析）</label>
    <input type="file" id="impFiles" accept=".md,.txt,text/markdown,text/plain" multiple>
    <label>或粘贴梗概文本</label>
    <textarea id="impText" style="min-height:160px" placeholder="把故事梗概粘贴到这里，支持 Markdown 标题分段：# 书名 / ## 主角 / ## 地点 / ## 第一卷 …"></textarea>
    <div class="actions" style="justify-content:flex-start;margin-top:10px"><button class="primary" id="impPreviewBtn">解析预览</button><span class="hint" id="impHint"></span></div>
    <div id="impPreview"></div>`,
    [{ label: '取消' }]);
  let draft = null;
  const fileInput = $('#impFiles', el);
  fileInput.onchange = async () => {
    const files = [...fileInput.files];
    if (!files.length) return;
    const texts = [];
    for (const f of files) {
      if (!/\.(md|txt)$/i.test(f.name)) { toast(`跳过不支持的文件：${f.name}`, true); continue; }
      texts.push(await f.text());
    }
    if (texts.length) { $('#impText', el).value = texts.join('\n\n'); $('#impHint', el).textContent = `已读入 ${texts.length} 个文件，点「解析预览」`; }
  };
  $('#impPreviewBtn', el).onclick = async () => {
    const text = $('#impText', el).value.trim();
    if (!text) return toast('先上传文件或粘贴梗概', true);
    const btn = $('#impPreviewBtn', el); btn.disabled = true; btn.textContent = '解析中…';
    try {
      draft = await api('POST', '/api/import/preview', { text });
      const vols = draft.outline.volumes || [], chars = draft.settings.characters || [];
      const fieldRows = [
        ['idea', '创意/梗概', draft.idea], ['genre', '题材', draft.genre],
        ['settings', '设定档案（含人物卡）', [draft.settings.world && '背景世界', draft.settings.theme && '主题', draft.settings.factions && '地图地点', draft.settings.powerSystem && '力量体系', draft.settings.mainConflict && '主线冲突', draft.settings.pacing && '爽点节奏', draft.settings.ending && '结尾', draft.settings.taboos && '避坑', draft.settings.folkRules && '民俗规矩', draft.settings.map?.places?.length && `地图${draft.settings.map.places.length}地点/${draft.settings.map.routes.length}路线`, draft.settings.relations?.nodes?.length && `关系导图${draft.settings.relations.nodes.length}人/${draft.settings.relations.edges.length}条`, draft.settings.ledger && '数值账本', draft.settings.bannedPhrases && '禁用句式', draft.settings.notes && '备注', chars.length && `人物${chars.length}人（${chars.map(c => c.name).join('、')}）`].filter(Boolean).join('、')],
        ['outline', '大纲分卷+前30章细纲', (vols.length ? vols.map(v => `${v.title}${v.chapterRange ? '（' + v.chapterRange + '）' : ''}`).join('；') : '') + ((draft.chapterPlans || []).length ? `；细纲${draft.chapterPlans.length}章` : '')],
        ['style', '文风档案', draft.style.features ? (draft.style.authors || '已识别') : ''],
        ['foreshadows', '伏笔/状态/时间线', [draft.foreshadows.length && `伏笔${draft.foreshadows.length}条`, (draft.state?.characters || []).length && `人物状态${draft.state.characters.length}人`, (draft.state?.timeline || []).length && `时间线${draft.state.timeline.length}条`].filter(Boolean).join('、')],
      ].filter(([, , v]) => v);
      $('#impPreview', el).innerHTML = `
        <label>书名</label><input type="text" id="impTitle" value="${esc(draft.title || '')}" placeholder="未识别到书名，请填写">
        ${draft.fillReport ? `<div class="label" style="margin-top:12px">格子填充率：${draft.fillReport.filled}/${draft.fillReport.total}${draft.fillReport.empty.length ? '，仍空：' + draft.fillReport.empty.join('、') : '，无空格子'}（自动补全处标注「待确认」）</div>` : ''}
        <div class="label" style="margin-top:12px">将导入的字段（勾选）${mode === 'append' ? ' · 追加合并，已有内容不覆盖，同名人物/分卷会报冲突' : ''}</div>
        ${fieldRows.map(([k, label, v]) => `<label class="imp-field"><input type="checkbox" data-imp="${k}" checked> <b>${label}</b><span class="muted"> ${esc(String(v).slice(0, 140))}</span></label>`).join('')}
        <div class="label" style="margin-top:12px">分段映射明细</div>
        <div class="imp-sections">${draft.sections.map(s => `<div><b>${esc(s.heading)}</b> → ${esc(s.mapped)} <span class="muted">（${s.chars}字）</span></div>`).join('')}</div>
        <div class="actions" style="justify-content:flex-end"><button class="primary" id="impConfirm">${mode === 'new' ? '确认创建作品' : '确认导入追加'}</button></div>`;
      $('#impConfirm', el).onclick = async () => {
        const selected = $$('input[data-imp]:checked', el).map(x => x.dataset.imp);
        if (!selected.length) return toast('至少勾选一个字段', true);
        const btn2 = $('#impConfirm', el); btn2.disabled = true;
        try {
          if (mode === 'new') {
            const d = JSON.parse(JSON.stringify(draft));
            if (!selected.includes('idea')) d.idea = '';
            if (!selected.includes('genre')) d.genre = '';
            if (!selected.includes('settings')) d.settings = {};
            if (!selected.includes('outline')) d.outline = {};
            if (!selected.includes('style')) d.style = {};
            if (!selected.includes('foreshadows')) { d.foreshadows = []; d.state = { characters: [], timeline: [] }; }
            if (!selected.includes('outline')) d.chapterPlans = [];
            const p = await api('POST', '/api/projects/import', { draft: d, title: $('#impTitle', el).value.trim() });
            close(); toast('已导入创建《' + p.title + '》'); openProject(p.id);
          } else {
            const r = await api('POST', '/api/projects/' + project.id + '/import', { draft, selected });
            setProject(r); close(); renderAll();
            const rep = r.report;
            const lines = [
              rep.added.length ? '已追加：' + [...new Set(rep.added)].join('、') : '',
              rep.conflicts.length ? '冲突（未覆盖）：' + rep.conflicts.join('；') : '',
              rep.skipped.length ? '跳过：' + [...new Set(rep.skipped)].join('、') : '',
            ].filter(Boolean).join('\n') || '没有新内容可导入';
            modal('导入结果', `<pre style="white-space:pre-wrap;font-family:inherit">${esc(lines)}</pre>`);
          }
        } catch (e) { toast(e.message, true); btn2.disabled = false; }
      };
    } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = '解析预览'; }
  };
}
$('#btnImportNew').onclick = () => openImport('new');
$('#btnImportAppend').onclick = () => { if (project) openImport('append'); };
$('#btnAddChapter') && ($('#btnAddChapter').onclick = () => {
  if (!project) return;
  const next = chaptersOf().length ? Math.max(...chaptersOf().map(c => c.num)) + 1 : 1;
  modal('手动新建章节', `<label>章节号</label><input type="number" id="acNum" value="${next}" min="1"><label>标题</label><input type="text" id="acTitle" placeholder="章节标题">`,
    [{ label: '取消' }, { label: '创建', primary: true, onClick: async (bg, close) => {
      try {
        const num = Number($('#acNum', bg).value);
        if (!Number.isInteger(num) || num < 1) return toast('章节号必须是正整数', true);
        if (chaptersOf().some(c => c.num === num)) return toast('第' + num + '章已存在', true);
        setProject(await api('PUT', '/api/projects/' + project.id + '/chapters', { num, title: $('#acTitle', bg).value.trim(), plan: {}, content: '' }));
        close(); stage = 'chapter'; currentNum = num; renderAll(); toast('已创建第' + num + '章');
      } catch (e) { toast(e.message, true); }
    } }]);
});

window.addEventListener('beforeunload', e => { if (dirty.chapter || Object.keys(dirty).some(k => k.startsWith('setting.'))) { e.preventDefault(); e.returnValue = ''; } });

// ---------- 启动 ----------
loadProjects();

