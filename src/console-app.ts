import type { OverviewResult, ProfilesResult, TopicsResult, ResearchListResult, ResearchDetailResult, TasksAndRemindersResult, TokenMetricsResult } from './console-data.js';
import type { getConsolePulse } from './console-pulse.js';

type Pulse = ReturnType<typeof getConsolePulse>;
type Device = { status: 'local' | 'unpaired' } | { status: 'approved' | 'pending'; expiresAt: number; id: string };
const tabs = [
  ['home', '首页', 'M3 10 12 3l9 7v10H3zM9 20v-7h6v7'],
  ['memory', '记忆', 'm12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5'],
  ['work', '事务', 'M6 5H4v16h16V5h-2M8 3h8v5H8zM8 14l3 3 5-6'],
  ['research', '研究', 'M4 3h13v7M4 3v18h8M7 7h6M7 11h2M19 18l3 3M20 15a4 4 0 1 1-8 0 4 4 0 0 1 8 0'],
  ['usage', '用量', 'M3 3v18h18M7 17v-6M13 17V5M19 17V9'],
] as const;
const view = document.querySelector('main')!;
const nav = document.querySelector('nav')!;
const dialog = document.querySelector('dialog')!;
const reload = document.querySelector<HTMLButtonElement>('#reload')!;
let device: Device = {status:'unpaired'};
let generation = 0;
let query = '';
let scope: TopicsResult['scope'] = 'active';
let offset = 0;
let period = 7;
let retryTimer: number | undefined;
let installPrompt: (() => void) | undefined;

function escapeHtml(value: unknown): string {
  return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#39;');
}

const h = escapeHtml;
const num = (n: number) => n.toLocaleString('zh-CN');
const room = (kind?: string | null) => kind === 'group' ? '群聊' : kind === 'private' ? '私聊' : '其他会话';
const time = (input?: number | string | null) => {
  if (!input) return '暂无记录';
  const dt = new Date(input);
  if (isNaN(dt.getTime())) return '未知时间';
  return dt.toLocaleString('zh-CN', {timeZone:'Asia/Shanghai',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
};
const labels = new Map(Object.entries({
  closed:'已结束', success:'成功', error:'失败', blocked:'受阻', delivered_partial:'部分送达',
  completed:'已完成', done:'已完成', failed:'失败', partial:'部分完成', interrupted:'中断', cancelled:'已取消',
  canceled:'已取消', running:'执行中', computing:'计算中', sending:'发送中', queued:'排队中', pending:'待处理',
  scheduled:'已安排', active:'进行中', delivered:'已送达', sent:'已发送', succeeded:'已成功', ready:'已就绪',
  archived:'已归档', scheduled_wait:'等待提醒', waiting:'等待中', awaiting_delivery:'待发送', self:'本人', inference:'推断', third_party:'他人提供',
}));
const badge = (status: string) => `<span class="badge ${['failed','interrupted'].includes(status)?'red':['done','completed','sent','delivered'].includes(status)?'green':''}">${h(labels.get(status) ?? status)}</span>`;
const section = (heading: string, body: string, aside = '') =>
  `<section class="panel"><div class="heading"><h2>${heading}</h2>${aside}</div>${body}</section>`;
const empty = (text: string) => `<p class="empty">${text}</p>`;
const title = (text:string, sub:string) => `<div class="page-title"><h1>${text}</h1><span class="sub">${sub}</span></div>`;
const metric = (text:string, value:string, href?:string) => href
  ? `<a href="#${href}"><small>${text} ›</small><b>${value}</b></a>`
  : `<div><small>${text}</small><b>${value}</b></div>`;
const row = (label:string, value:string) => `<div class="row"><span>${label}</span><strong>${value}</strong></div>`;
function bars(days: {date:string; value:number}[]) {
  const max = Math.max(1,...days.map(d=>d.value));
  return `<div class="bars">${days.map(({date,value})=>{
    const height = value ? Math.max(4,Math.round(90*value/max)) : 2;
    return `<div><b>${value>9999?(value/10000).toFixed(1)+'万':num(value)}</b>
      <svg viewBox="0 0 28 94" preserveAspectRatio="none" aria-hidden="true">
      <rect x="3" width="22" y="${94-height}" height="${height}" rx="${Math.min(6,height/2)}"/></svg>
      <small>${h(date.slice(5).replace('-','/'))}</small></div>`;
  }).join('')}</div>`;
}

async function api<T>(path:string, method='GET'):Promise<T> {
  const response = await fetch('./'+path, {
    method, cache:'no-store', credentials:'same-origin', headers:{'X-PA-Console':'1'},
    signal:AbortSignal.timeout(15000),
  });
  if (response.status === 401) throw new Error('unpaired');
  if (!response.ok) throw new Error(String(response.status));
  return response.json();
}

function dashboard(data:OverviewResult, pulse:Pulse) {
  const g = pulse.gateway;
  const lastReady = g?.pidAlive && g.state === 'ready';
  const status = !g ? '无网关记录' : g.pidAlive === false ? '进程未运行' : lastReady ? '上次记录 · QQ 就绪' : '状态待确认';
  const tasks = g ? `处理 ${g.computing} · 排队 ${g.queued}<br>记录于 ${time(g.updatedAt)}` : '当前仅展示本地数据';
  const c = data.counts;
  const total = pulse.days.reduce((n,d)=>n+d.messages,0);
  const roomRows = pulse.rooms.map(r=>`<details><summary><span class="avatar">${room(r.kind)[0]}</span><span class="grow">${room(r.kind)}
    <small>最近消息 · ${time(r.lastAt)}</small></span><b>${num(r.messages)} 条</b></summary>
    ${row('活跃话题 / 已归档',num(r.activeTopics)+' / '+num(r.archivedTopics))}
    ${row('上下文摘要版本',num(r.revision))}${row('已整理至消息序号',num(r.completedSeq))}</details>`).join('');
  return `<section class="hero"><div><span class="eyebrow"><i class="${lastReady?'on':''}"></i>${status}</span>
    <h1>今日 ${num(pulse.days.at(-1)?.messages ?? 0)} 条</h1><p>${tasks}</p></div><img alt="" src="./companion.svg"></section>
    <div class="metrics panel">${metric('累计消息',num(c.messages))}${metric('活跃话题',num(pulse.memory.activeTopics),'memory')}${metric('人物画像',num(c.activePersonProfiles),'people')}</div>
    <div class="grid"><div>
    ${section('近 7 天消息',bars(pulse.days.map(d=>({date:d.date,value:d.messages}))),`<span class="sub">共 ${num(total)} 条</span>`)}
    ${section('会话',roomRows||empty('暂无会话'))}
    ${section('记忆整理',row('已归档话题',num(pulse.memory.archivedTopics))+row('待观察',num(pulse.memory.observations))+row('待建立索引',num(pulse.memory.unindexed)), '<a href="#memory">查看记忆 ›</a>')}
    </div><div>
    ${section('最近处理',pulse.recent.map(r=>`<div class="row"><span>${room(r.kind)}<small>${time(r.updatedAt)}</small></span>${badge(r.status)}</div>`).join('')||empty('暂无处理记录'),'<a href="#work">事务 ›</a>')}
    ${section('运行信息',
      row('模型',h(g?.model || '暂无记录')) + row('网关状态记录于',time(g?.updatedAt))+
      row('数据读取于',time(pulse.generatedAt)) + row('数据库版本', data.schemaVersion ? 'v'+data.schemaVersion : '未知')+
      `<details><summary>存储与后台服务</summary>
        ${data.databases.map(db=>row(h(db.name),db.exists?(db.bytes/1048576).toFixed(2)+' MB':'未发现')).join('')}
        ${row('最近日报',data.latestTrending?time(data.latestTrending.updatedAt)+' '+badge(data.latestTrending.state):'暂无')}
        ${row('最近晨报',data.latestBriefing?time(data.latestBriefing.updatedAt)+' '+badge(data.latestBriefing.status):'暂无')}
      </details>`)}
    </div></div>`;
}

const memoryNav = (key:string) => `<div class="segments">${[['memory','话题'],['people','人物画像'],['self','初号机']].map(([id,label])=>
  `<a href="#${id}" ${key===id?'aria-current="page"':''}>${label}</a>`).join('')}</div>`;

function topics(data:TopicsResult) {
  const chips = [['active','活跃',data.activeCount],['archived','已归档',data.archivedCount],['all','全部',data.activeCount+data.archivedCount]];
  return title('记忆','话题与画像')+memoryNav('memory')+`<form id="search" class="search">
    <input type="search" aria-label="查找话题" placeholder="搜索摘要或房间号" maxlength="200" value="${h(query)}"><button class="primary">搜索</button></form>
    <div class="filters">${chips.map(([key,label,n])=>`<button data-scope="${key}" aria-pressed="${data.scope===key}">${label} ${n}</button>`).join('')}</div>
    <p class="sub">归档话题仅供查阅，不会自动带入聊天。</p>
    ${data.items.map(t=>`<article class="panel topic"><div class="heading"><small>${room(t.room?.roomType)} · ${time(t.createdAt)}</small>${t.archived?badge('archived'):''}</div><p>${h(t.summary)}</p></article>`).join('')||empty('没有匹配的话题')}
    <div class="paging"><button data-offset="${offset-data.limit}" ${offset?'':'disabled'}>上一页</button>
    <span>${data.total?offset+1:0}–${offset+data.items.length} / ${data.total}</span>
    <button data-offset="${offset+data.limit}" ${offset+data.items.length<data.total?'':'disabled'}>下一页</button></div>`;
}

function profiles(data:ProfilesResult,key:string) {
  const sp=data.selfProfile;
  const head=title('记忆','话题与画像')+memoryNav(key)+'<p class="sub">连续版本的内容和来源相同时，合计为一个状态。</p>';
  if(key==='self') return head+section('自我画像',`<small>${sp.stateCount} 个历史状态 · v${sp.version} · ${time(sp.updatedAt)}</small><p class="prose">${h(sp.content||'暂无画像')}</p>`)+
    section('待整理建议',sp.pending.map(p=>`<p>${h(p.content)}</p><small>${time(p.createdAt)}</small>`).join('')||empty('暂无建议'));
  return head+(data.personProfiles.map((p,i)=>{
    const name = p.displayNames.join(' / ') || '未命名人物 '+(i+1);
    return `<details class="panel"><summary><span class="avatar">${h(Array.from(name)[0])}</span><span class="grow">${h(name)}
      <small>${p.facts.length} 条事实 · ${p.stateCount} 个状态 · v${p.revision}</small></span></summary>
      <p class="sub">${p.sourceCount} 条来源 · ${p.pendingCount} 条待整理 · ${time(p.updatedAt)}</p>
      ${p.facts.map(f=>`<div class="fact">${badge(f.sourceType)} <small>${f.messageIds.length} 条依据</small><p>${h(f.content)}</p></div>`).join('')||empty('暂无已生效的画像')}</details>`;
  }).join('')||empty('暂无人物'));
}

function work(data:TasksAndRemindersResult) {
  return title('事务','任务与提醒')+`<div class="grid"><div>`+
    section('提醒',data.reminders.map(r=>row(h(r.goal)+`<small>${time(r.remindAtMs)} · ${room(r.roomType)}</small>`,badge(r.status))).join('')||empty('暂无待办提醒'))+
    section('近期已发送',data.reminderHistory.map(r=>row(h(r.goal),time(r.sentAtMs))).join('')||empty('暂无已发送的提醒'))+
    '</div><div>'+section('后台任务',data.coordinatorTasks.map(t=>`<details><summary><span class="grow">${h(t.title||t.goalSnippet)}<small>${time(t.updatedAt)}</small></span>${badge(t.conclusionStatus || t.status)}</summary>
      <p>${h(t.goalSnippet)}</p>${row('执行能力',h(t.capability))}
      ${row('任务阶段',badge(t.status))}${t.conclusionStatus?row('执行结论',badge(t.conclusionStatus)):''}
      ${t.deliveryStatus?row('投递',badge(t.deliveryStatus)):''}</details>`).join('')||empty('暂无后台任务'))+
    section('文档附件',data.documents.map(d=>row(h(d.fileName),num(d.totalChars)+' 字')).join('')||empty('暂无文档'))+'</div></div>';
}

function research(data:ResearchListResult) {
  return title('深度研究',`共 ${data.total} 项`)+(data.items.map(t=>`<a href="#report/${encodeURIComponent(t.id)}" class="panel report">
    <div class="heading">${badge(t.status)}<small>${time(t.updatedAt)} ›</small></div>
    <h2>${h(t.title||t.goal)}</h2><p class="sub clamp">${h(t.abstract||t.reason||t.goal)}</p>
    ${t.archived?badge('archived'):''}</a>`).join('')||empty('暂无研究任务'));
}

function report(data:ResearchDetailResult) {
  return `<a class="back" href="#research">‹ 全部研究</a><article class="panel">
    <div class="heading">${badge(data.status)}<small>${time(data.updatedAt)}</small></div>
    <h1>${h(data.title||data.goal)}</h1><p>${h(data.goal)}</p>
    ${data.reason?`<p class="sub">${h(data.reason)}</p>`:''}
    <div class="prose">${h(data.reportMarkdown||data.abstract||'暂无可读取的报告正文')}</div>
    ${data.truncated?'<p class="sub">仅显示报告前 64 KiB</p>':''}
    ${data.urls.length?`<details><summary>参考来源 · ${data.urls.length}</summary>${data.urls.map(u=>`<p>${h(u)}</p>`).join('')}</details>`:''}</article>`;
}

function usage(data:TokenMetricsResult) {
  const t=data.totals;
  return title('用量','北京时间')+
    `<div class="segments">${[7,14,30].map(n=>`<button data-period="${n}" aria-pressed="${period===n}">近 ${n} 天</button>`).join('')}</div>`+
    (data.days.length?section('模型调用',`<div class="metrics">${metric('调用次数',num(t.calls))}${metric('缓存命中',t.inputTokens?(t.cacheHitRate*100).toFixed(1)+'%':'—')}</div>
      ${row('输入 Token',num(t.inputTokens))}${row('其中缓存读取',num(t.cacheReadTokens))}${row('输出 Token',num(t.outputTokens))}`)+
    section('每天调用次数',period===7?bars(data.days.map(d=>({date:d.date,value:d.calls}))):
      data.days.slice().reverse().map(d=>row(h(d.date),num(d.calls)+' 次')).join(''))+
    section('每日 Token',data.days.slice().reverse().filter(d=>d.calls).map(d=>`<details><summary><span class="grow">${h(d.date)}</span>${num(d.inputTokens+d.outputTokens)}</summary>
      ${row('输入',num(d.inputTokens))}${row('缓存读取',num(d.cacheReadTokens))}${row('输出',num(d.outputTokens))}</details>`).join('')||empty('没有调用记录'))+
    '<p class="sub">仅统计诊断索引中有用量记录的调用。输入已包含缓存读取。</p>':empty('未找到诊断索引'));
}

async function render(key:string):Promise<string> {
  switch(key) {
    case 'memory': {
      const params=new URLSearchParams({query,scope,offset:String(offset),limit:'15'});
      return topics(await api<TopicsResult>('api/topics?'+params));
    }
    case 'people':
    case 'self': return profiles(await api<ProfilesResult>('api/profiles'),key);
    case 'work': return work(await api<TasksAndRemindersResult>('api/tasks'));
    case 'research': return research(await api<ResearchListResult>('api/research?limit=100'));
    case 'usage': return usage(await api<TokenMetricsResult>('api/tokens?period=calendar&days='+period));
    default: {
      if (/^report\/R[\da-f]{32}$/.test(key)) return report(await api<ResearchDetailResult>('api/research/'+key.slice(7)));
      const [overview,pulse]=await Promise.all([api<OverviewResult>('api/overview'),api<Pulse>('api/pulse')]);
      return dashboard(overview,pulse);
    }
  }
}

function pairScreen(state:Device) {
  const pending=state.status==='pending';
  return `<div class="welcome"><section class="hero"><div><span class="eyebrow">PA · 个人助理</span><h1>初号机</h1><p>私人只读控制台</p></div><img src="./companion.svg" alt=""></section>
    <section class="panel"><h2>${pending?'等待设备审批':'连接你的设备'}</h2>
    ${pending?`<p>请在管理端核对并批准这个设备编号。通过后页面会自动打开。</p>
    <button class="pair-id" data-action="copy" aria-label="复制设备编号">${h(state.id)}</button><small id="copy-tip">点按复制设备编号</small><p class="sub">申请有效至 ${time(state.expiresAt)}，北京时间</p>
    <button class="primary wide" data-action="refresh">检查审批状态</button><button data-action="logout">取消申请</button>`:
    `<p>仅获准设备可查看运行数据、画像和研究报告。请在自己的设备上申请。</p>
    <button class="primary wide" data-action="pair">申请配对</button>
    <button data-action="info">如何添加到手机主屏幕？</button>`}
    </section></div>`;
}

function openDevice() {
  const account=document.querySelector('#account')!;
  account.innerHTML=(device.status==='local'?'<p>本地只读模式</p>':
    device.status==='approved'?`<p>已批准的设备 · ${h(device.id)}<br>有效至 ${time(device.expiresAt)}，北京时间</p>
    <button class="danger" data-action="logout">退出并撤销本设备</button>`:'<p>设备尚未批准</p>')+
    (installPrompt?'<button class="primary wide" data-action="install">安装初号机</button>':'');
  dialog.showModal();
}

async function load(action='refresh') {
  const request=++generation;
  window.clearTimeout(retryTimer);
  reload.disabled=true;
  const key=location.hash.slice(1)||'home';
  const active=key==='people'||key==='self'?'memory':key.startsWith('report/')?'research':key;
  if(action==='logout'||action==='route') view.innerHTML=empty('正在读取…');
  if(action==='logout') { query=''; offset=0; scope='active'; nav.hidden=true; }
  try {
    const next=await api<Device>('device',action==='pair'?'POST':action==='logout'?'DELETE':'GET');
    if(request!==generation) return;
    device=next;
    if(device.status==='pending'||device.status==='unpaired') {
      nav.hidden=true;
      view.innerHTML=pairScreen(device);
      if(device.status==='pending') retryTimer=window.setTimeout(()=>void load(),4500);
      return;
    }
    nav.hidden=false;
    nav.innerHTML=tabs.map(([id,label,icon])=>`<a href="#${id}" ${id===active?'aria-current="page"':''}>
      <svg viewBox="0 0 24 24"><path d="${icon}"/></svg>${label}</a>`).join('');
    const content=await render(key);
    if(request!==generation) return;
    view.innerHTML=content;
    if(action!=='refresh') window.scrollTo(0,0);
    if(device.status==='approved') retryTimer=window.setTimeout(checkAccess,30000);
  } catch(error) {
    if(request!==generation) return;
    if(error instanceof Error && error.message==='unpaired') {
      device={status:'unpaired'};
      nav.hidden=true;
      view.innerHTML=pairScreen(device);
      return;
    }
    const msg=error instanceof Error && error.message==='429'?'申请过于频繁，请稍后重试':'暂时无法读取，请检查连接后重试';
    view.innerHTML=empty(msg)+'<button class="primary wide" data-action="refresh">重新加载</button>';
  } finally {
    if(request===generation) reload.disabled=false;
  }
}

async function checkAccess() {
  const current=generation;
  try {
    const next=await api<Device>('device');
    if(current!==generation) return;
    if(next.status!=='approved') return void load('route');
    retryTimer=window.setTimeout(checkAccess,30000);
  } catch {
    if(current===generation) void load('route');
  }
}

document.addEventListener('submit',event=>{
  if(!(event.target instanceof HTMLFormElement)||event.target.id!=='search') return;
  event.preventDefault();
  query=event.target.querySelector('input')!.value.trim();
  offset=0;
  void load('search');
});
document.addEventListener('click',event=>{
  const button=event.target instanceof Element?event.target.closest('button'):null;
  if(!button||button.disabled) return;
  const d=button.dataset;
  if(button.id==='info'||d.action==='info') return openDevice();
  if(button.id==='reload'||d.action==='refresh') return void load();
  if(d.action==='install'&&installPrompt){installPrompt();dialog.close();return;}
  if(d.action==='copy' && device.status==='pending') {
    const tip=document.querySelector('#copy-tip')!;
    navigator.clipboard?.writeText(device.id).then(()=>{tip.textContent='设备编号已复制';},
      ()=>{tip.textContent='请长按编号复制';});
    return;
  }
  if(d.action==='pair'||d.action==='logout') {
    if(d.action==='logout'&&device.status==='approved'&&!confirm('撤销后需要重新申请配对。确认退出？')) return;
    dialog.close();
    button.disabled=true;
    return void load(d.action);
  }
  if(d.scope==='active'||d.scope==='archived'||d.scope==='all'){
    scope=d.scope;
    query=document.querySelector<HTMLInputElement>('#search input')!.value.trim();
    offset=0;
  } else if(d.offset!==undefined) offset=Number(d.offset);
  else if(d.period!==undefined) period=Number(d.period);
  else return;
  void load('filter');
});

window.addEventListener('beforeinstallprompt',event=>{
  if('prompt' in event&&typeof event.prompt==='function'){
    event.preventDefault();
    const prompt=event.prompt;
    installPrompt=()=>Reflect.apply(prompt,event,[]);
  }
});
window.addEventListener('appinstalled',()=>{installPrompt=undefined;});
window.addEventListener('hashchange',()=>void load('route'));
window.addEventListener('pageshow',event=>{if(event.persisted) void load('route');});
document.addEventListener('visibilitychange',()=>{
  if(document.hidden && device.status!=='local'){
    ++generation;
    window.clearTimeout(retryTimer);
    dialog.close();
    view.innerHTML=empty('正在连接…');
  } else if(!document.hidden) void load('route');
});
if('serviceWorker' in navigator) void navigator.serviceWorker.register('./sw.js').catch(()=>undefined);
void load();
