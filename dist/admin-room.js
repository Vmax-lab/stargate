// Admin console from the approved prototype: 成员与额度, 维护模式 and 云盘连接 as
// plain tables on one page. Quotas save through policy.save, maintenance through
// maintenance.set, the Aliyun account through cloud.auth.*; limits and reasons open in sheets.
import {registerAdminSection} from './admin-ui.js';
import {memberForRoute} from './navigation.js';
import {openSheet,closeSheet,confirmSheet} from './sheet-ui.js';
import {infoHTML} from './workbench-ui.js';
import {keepOpen} from './keep-open.js';
import {identityPortalLink,ownAccounts,accountButtons,inviteLine,accountClick} from './team-accounts-ui.js';
const esc=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const pending=u=>u.enabled&&u.role!=='admin'&&!u.approvedAt&&u.total===0;
const roleLabel=u=>!u.enabled?'已停用':u.role==='admin'?'管理员':pending(u)?'待审批':'成员';
const short=id=>String(id||'').replace(/^amax-/,'');
const when=value=>{const date=new Date(value);return Number.isFinite(date.getTime())?date.toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}):'';};

export function adminRoomUI(store,{machines,refresh}){
  // Another team's server is borrowed by administrators only; members are never granted it.
  const own=()=>machines.filter(m=>!m.borrowed);
  let memberSheet=null;
  const changed=async ctx=>{await store.call('state',{}, {signal:ctx.signal});if(!ctx.signal.aborted)await refresh();};
  const capacity=()=>own().reduce((sum,m)=>sum+(m.cards||0),0);
  const sheetHead=(eyebrow,title)=>`<div class="pr-sheet-head"><div><div class="page-eyebrow">${eyebrow}</div><div class="pr-sheet-title">${title}</div></div><button type="button" class="jr-x" data-sheet-close aria-label="关闭">✕</button></div>`;

  // 成员与额度
  registerAdminSection({id:'members',title:'成员与额度',order:10,mount(el,ctx){
    let filter='all',invite=null;const sheet=document.createElement('dialog');sheet.className='pr-sheet adm-sheet';sheet.setAttribute('aria-label','服务器额度');document.body.append(sheet);memberSheet=sheet;
    el.className='adm-sec';
    function rows(){return [...store.users].filter(u=>filter!=='pending'||pending(u)).sort((a,b)=>Number(pending(b))-Number(pending(a))||a.username.localeCompare(b.username,'zh-CN'));}
    // A refresh rewrites only the rows that changed and leaves the rest of the section in place: rewriting the
    // whole section every 15 s made Safari throw the page back toward the top.
    let shown=null,locatedKey=null,autoSwitchedFor=null;
    function syncLocatedMember(targetId){
      const existingNotice=el.querySelector('[data-adm-locate-notice]');
      for(const tr of el.querySelectorAll('tr[data-adm-located]')){
        if(tr.dataset.admUser!==targetId){tr.removeAttribute('data-adm-located');tr.removeAttribute('aria-current');}
      }
      if(!targetId){existingNotice?.remove();locatedKey=null;return;}
      const user=store.users.find(u=>u.id===targetId)||null;
      const row=user?el.querySelector(`.adm-tbl>tbody>tr[data-adm-user="${CSS.escape(targetId)}"]`):null;
      if(row){row.dataset.admLocated='true';row.setAttribute('aria-current','true');}
      let notice=existingNotice;
      if(!notice){
        notice=document.createElement('p');
        notice.className='jr-hint adm-lede';
        notice.dataset.admLocateNotice='1';
        notice.setAttribute('role','status');
        const headEl=el.querySelector('.adm-head');
        if(headEl)headEl.after(notice);else el.prepend(notice);
      }
      if(row){
        notice.textContent=`已定位成员：${user.name||user.username}（${user.username}）。如需调整额度，请点击该行的“编辑”或“批准全部额度”。`;
        notice.dataset.admLocateState='found';
      }else if(user){
        notice.textContent=`成员 ${user.name||user.username}（${user.username}）不在当前筛选列表里，请切换到“全部”查看。`;
        notice.dataset.admLocateState='filtered';
      }else{
        notice.textContent=`当前站点成员列表里找不到这位成员（ID：${targetId}），可能尚未同步到本站、尚未开通本站权限，或地址有误。`;
        notice.dataset.admLocateState='missing';
      }
      const key=`${targetId}:${notice.dataset.admLocateState}`;
      if(locatedKey!==key){
        locatedKey=key;
        (row||notice).scrollIntoView({block:row?'center':'start',behavior:'instant'});
      }
    }
    function render(){
      const targetId=memberForRoute(location.hash);
      if(!targetId)autoSwitchedFor=null;
      else if(targetId!==autoSwitchedFor){
        autoSwitchedFor=targetId;
        if(filter==='pending'&&store.users.some(u=>u.id===targetId))filter='all';
      }
      const list=rows(),waiting=store.users.filter(pending).length,manage=identityPortalLink('/manage');
      const accounts=ownAccounts()?inviteLine(invite):manage?`<p class="jr-hint adm-lede">账号、角色和停用在 <a class="jr-link" href="${esc(manage)}" target="_blank" rel="noopener">J4RV1S 主站</a> 管理。</p>`:'';
      const head=`<div class="adm-head"><h2>成员与额度</h2><div class="jr-seg" role="group" aria-label="成员范围"><button type="button" data-adm-filter="all" aria-pressed="${filter==='all'}">全部 ${store.users.length}</button><button type="button" data-adm-filter="pending" aria-pressed="${filter==='pending'}">待审批 ${waiting}</button></div></div>
        ${accounts}
        <div class="adm-scroll"><table class="adm-tbl adm-members"><thead><tr><th>成员</th><th>角色</th><th>同时最多</th><th>每台最多</th><th>正在用</th><th><span class="sr-only">操作</span></th></tr></thead><tbody>`;
      const body=list.length?list.map(u=>{
          const admin=u.role==='admin',limits=Object.entries(u.limits||{}).filter(([,n])=>n>0);
          return `<tr data-adm-user="${esc(u.id)}"><td><div class="adm-name">${esc(u.name||u.username)}</div><div class="adm-sub">${esc(u.username)}</div></td><td class="adm-sub">${roleLabel(u)}</td>
            <td>${admin?'<span class="adm-sub">不限（管理员）</span>':`<span class="adm-n">${u.total} 张</span>`}</td>
            <td class="adm-sub adm-caps">${admin?'全部':limits.length?limits.map(([m,n])=>`<span class="adm-cap">${esc(short(m))} <b>${n}</b></span>`).join(' '):'未授权'}</td>
            <td class="adm-n${!admin&&u.total>0&&store.usage(u.id)>u.total?' over':''}">${store.usage(u.id)} 张</td>
            <td class="adm-acts${ownAccounts()?' adm-own':''}">${admin?'':`${pending(u)?'<button type="button" class="jr-btn primary" data-adm-full>批准全部额度</button>':''}<button type="button" class="jr-link" data-adm-edit>编辑</button>`}${accountButtons(u)}</td></tr>`;}):['<tr><td colspan="6" class="adm-sub">暂无待审批成员。</td></tr>'];
      const tail=`</tbody></table></div>
        <div class="jr-hint">同卡共享算一张，超出额度先在平台排队；管理员不限。${infoHTML('额度是你同时能占用的显卡张数，同一张卡上的多个共享任务只算一张。提交不受额度限制；超出额度的任务先在平台排队，有额度时再派发。','用卡额度')}</div>`;
      const before=shown;shown={head,body,tail};
      if(before?.head===head&&before.tail===tail&&before.body.length===body.length){
        const current=el.querySelectorAll('.adm-tbl>tbody>tr');
        for(const [index,row] of body.entries())if(row!==before.body[index]&&current[index]){
          const next=document.createElement('template');next.innerHTML=`<table><tbody>${row}</tbody></table>`;current[index].replaceWith(next.content.querySelector('tr'));
        }
        syncLocatedMember(targetId);
        return;
      }
      keepOpen(el,()=>{el.innerHTML=head+body.join('')+tail;});
      syncLocatedMember(targetId);
    }
    function editLimits(user){
      const draft=store.get(user.id);
      sheet.innerHTML=`<div class="pr-sheet-in">${sheetHead('服务器额度',esc(draft.name||draft.username))}
        <div class="adm-limits">${own().map(m=>`<label class="adm-limit"><input type="checkbox" data-adm-machine="${esc(m.id)}" ${draft.limits[m.id]?'checked':''}><span class="adm-name">${esc(m.id)}</span><span class="adm-sub">${m.cards} × ${esc(m.model||'')}</span><span class="adm-limit-n">最多 <input class="jr-input adm-num" type="number" min="1" max="${m.cards}" data-adm-limit="${esc(m.id)}" value="${draft.limits[m.id]||m.cards}" ${draft.limits[m.id]?'':'disabled'}> / ${m.cards} 张</span></label>`).join('')}</div>
        <label class="adm-total"><span>同时最多用卡（所有服务器加起来）</span><input class="jr-input adm-num" type="number" min="0" max="${capacity()}" data-adm-total value="${draft.total}"> / ${capacity()} 张</label>
        <p class="adm-hint">每台上限与同时总上限一起生效。已派发到节点的任务占额度；超出额度的任务留在平台等待，不占额度。</p>
        <p class="jr-error" data-adm-error role="alert" hidden></p>
        <div class="jr-actions"><button type="button" class="jr-btn ghost" data-sheet-close>取消</button><button type="button" class="jr-btn primary" data-adm-save>${pending(user)?'批准授权':'保存'}</button></div></div>`;
      const error=sheet.querySelector('[data-adm-error]');
      const showError=message=>{
        error.textContent=message;error.hidden=false;error.scrollIntoView({block:'nearest'});
      };
      sheet.oninput=()=>{error.hidden=true;};
      sheet.onchange=event=>{const id=event.target.dataset.admMachine;if(!id)return;const input=sheet.querySelector(`[data-adm-limit="${CSS.escape(id)}"]`);input.disabled=!event.target.checked;};
      sheet.onclick=async event=>{
        if(event.target.closest('[data-sheet-close]')){closeSheet(sheet);return;}
        if(!event.target.closest('[data-adm-save]'))return;
        const limits={};for(const box of sheet.querySelectorAll('[data-adm-machine]'))if(box.checked)limits[box.dataset.admMachine]=Number(sheet.querySelector(`[data-adm-limit="${CSS.escape(box.dataset.admMachine)}"]`).value);
        const total=Number(sheet.querySelector('[data-adm-total]').value);
        if(!Number.isSafeInteger(total)||total<0||Object.entries(limits).some(([id,n])=>!Number.isSafeInteger(n)||n<1||n>(own().find(m=>m.id===id)?.cards||0)))return showError('额度要是整数，并且不超过服务器的卡数。');
        const sum=Object.values(limits).reduce((cards,n)=>cards+n,0);
        if(total>sum){
          const canRaise=own().some(m=>limits[m.id]>0&&limits[m.id]<m.cards);
          const advice=canRaise?'请调低总上限，或调高每台的「最多」。'
            :sum<capacity()?'请调低总上限，或勾选更多服务器。':'请调低总上限。';
          return showError(sum?`总上限不能超过所选服务器的上限合计（当前 ${sum} 张）。${advice}`
            :'尚未勾选服务器。请先勾选服务器，或将总上限设为 0。');
        }
        const button=event.target.closest('[data-adm-save]');button.disabled=true;
        try{await store.save(user.id,{...draft,limits,total});await changed(ctx);if(ctx.signal.aborted)return;closeSheet(sheet);ctx.toast(pending(user)?'已批准授权':'额度已保存');}
        catch(problem){if(!ctx.signal.aborted)showError(problem.message);}finally{button.disabled=false;}
      };
      sheet.addEventListener('cancel',event=>{event.preventDefault();closeSheet(sheet);},{once:true});
      openSheet(sheet);
    }
    el.addEventListener('click',event=>{
      const f=event.target.closest('[data-adm-filter]');if(f){filter=f.dataset.admFilter;render();return;}
      if(event.target.closest('[data-invite]')){store.call('invites.rotate',{role:'member'}).then(loadInvite).catch(error=>ctx.toast(error.message));return;}
      const row=event.target.closest('[data-adm-user]');if(!row)return;const user=store.users.find(u=>u.id===row.dataset.admUser);if(!user)return;
      if(event.target.closest('[data-adm-edit]')){editLimits(user);return;}
      accountClick(event,user,{store,ctx,changed});
      if(event.target.closest('[data-adm-full]'))confirmSheet({signal:ctx.signal,title:`批准 ${user.name||user.username}？`,body:'给这位成员所有服务器的最大额度。之后可以在“编辑”里收紧。',action:'批准',run:async()=>{await store.call('policy.full',{userId:user.id});await changed(ctx);ctx.toast('已批准全部用卡额度');}});
    },{signal:ctx.signal});
    const loadInvite=async()=>{invite=(await store.call('invites.list')).code;if(!ctx.signal.aborted)render();};
    if(ownAccounts())loadInvite().catch(error=>ctx.toast(error.message));
    ctx.subscribe(render);
  },unmount(){memberSheet?.close();memberSheet?.remove();memberSheet=null;}});

  // 维护模式
  registerAdminSection({id:'maintenance',title:'维护模式',order:20,mount(el,ctx){
    el.className='adm-sec';
    const table=document.createElement('div'),sheet=document.createElement('dialog');sheet.className='pr-sheet adm-sheet';sheet.id='maintenance-settings-dialog';sheet.setAttribute('aria-label','开启维护');document.body.append(sheet);
    el.append(table);
    let maintenanceScope='all';
    const focusToggle=()=>{if(!ctx.signal.aborted)table.querySelector(`[data-adm-scope="${CSS.escape(maintenanceScope)}"] [data-maintenance-settings]`)?.focus({preventScroll:true});};
    sheet.addEventListener('close',focusToggle,{signal:ctx.signal});
    const state=()=>store.data?.operationalMaintenance||{global:null,machines:{}};
    // A refresh with nothing new leaves the table alone, as 成员与额度 does: rewriting it moved the page in Safari.
    let shown='';
    function render(){
      const m=state(),rows=[{scope:'all',name:'全平台',entry:m.global},...machines.map(machine=>({scope:machine.id,name:machine.id,entry:m.machines?.[machine.id]||null}))];
      const html=`<div class="adm-head"><h2>维护模式</h2></div><p class="jr-hint adm-lede">开启后不再接新任务，正在跑的任务继续。</p>
        <div class="adm-scroll"><table class="adm-tbl adm-scopes"><tbody>${rows.map(row=>`<tr data-adm-scope="${esc(row.scope)}"><td><div class="adm-name">${esc(row.name)}</div>${row.entry?`<div class="adm-sub">${esc(row.entry.reason||'未写原因')}${row.entry.since?' · 自 '+esc(when(row.entry.since)):''}</div>`:''}</td><td class="adm-sub">${row.entry?'<span class="jr-chip queue">维护中</span>':m.global&&row.scope!=='all'?'随全平台维护':''}</td><td class="adm-acts"><button type="button" class="adm-tog" role="switch" aria-checked="${!!row.entry}" aria-label="${esc(row.name)} 维护模式" data-maintenance-settings></button></td></tr>`).join('')}</tbody></table></div>`;
      if(html===shown)return;shown=html;table.innerHTML=html;
    }
    function enable(scope,name){
      maintenanceScope=scope;
      sheet.innerHTML=`<div class="pr-sheet-in">${sheetHead('开启维护',esc(name))}<form data-adm-maint><label class="adm-field">原因（会显示给成员${scope==='all'?'，也会显示在登录页，不要写服务器内部信息':''}）<textarea class="jr-input" id="maintenance-settings-reason" name="reason" maxlength="200" required></textarea></label><p class="jr-error" data-adm-error hidden></p><div class="jr-actions"><button type="button" class="jr-btn ghost" data-sheet-close>取消</button><button type="submit" class="jr-btn primary">开启维护</button></div></form></div>`;
      sheet.querySelector('form').onsubmit=async event=>{event.preventDefault();const error=sheet.querySelector('[data-adm-error]');
        try{await store.call('maintenance.set',{scope,enabled:true,reason:event.target.reason.value});await changed(ctx);if(ctx.signal.aborted)return;closeSheet(sheet);ctx.toast('维护已启用；已有任务不会自动结束');}
        catch(problem){if(!ctx.signal.aborted){error.textContent=problem.message;error.hidden=false;}}};
      sheet.onclick=event=>{if(event.target.closest('[data-sheet-close]'))closeSheet(sheet);};
      sheet.addEventListener('cancel',event=>{event.preventDefault();closeSheet(sheet);},{once:true});
      openSheet(sheet);sheet.querySelector('textarea').focus();
    }
    table.addEventListener('click',event=>{
      const toggle=event.target.closest('[data-maintenance-settings]');if(!toggle)return;
      const row=toggle.closest('[data-adm-scope]'),scope=row.dataset.admScope,name=scope==='all'?'全平台':scope;
      if(toggle.getAttribute('aria-checked')!=='true'){enable(scope,name);return;}
      maintenanceScope=scope;
      confirmSheet({signal:ctx.signal,onClose:focusToggle,title:`解除 ${name} 的维护？`,body:'解除后立即恢复接新任务。',action:'解除维护',run:async()=>{await store.call('maintenance.set',{scope,enabled:false});await changed(ctx);ctx.toast('已明确解除所选范围的维护');}});
    },{signal:ctx.signal});
    ctx.subscribe(render);
  },unmount(){document.querySelector('#maintenance-settings-dialog')?.remove();}});

  // 云盘连接：成员导入阿里云盘分享时用的后台账号，只有管理员扫码连接或断开。
  registerAdminSection({id:'cloud',title:'云盘连接',order:30,mount(el,ctx){
    el.className='adm-sec';
    const words={NEW:'请先扫码。',SCANED:'请在阿里云盘 App 内确认。',CONFIRMED:'云盘已连接。',EXPIRED:'二维码已过期，请重新连接。',CANCELED:'已取消授权。'};
    let info=null,login=null,busy=false,note='';
    function render(){
      const connected=info?.aliyunConnected===true,known=typeof info?.aliyunConnected==='boolean',off=busy?'disabled':'';
      el.innerHTML=`<div class="adm-head"><h2>云盘连接</h2></div><p class="jr-hint adm-lede">成员导入阿里云盘分享时用这个账号。扫码授权可能允许访问整个云盘，只连接你有权使用的账号。</p>
        <div class="adm-scroll"><table class="adm-tbl"><tbody><tr><td><div class="adm-name">阿里云盘</div><div class="adm-sub" id="cloud-auth-status" role="status">${esc(note)}</div></td>
          <td class="adm-sub">${connected?'<span class="jr-chip run">已连接</span>':known?'未连接':'状态未知'}</td>
          <td class="adm-acts"><button type="button" class="jr-btn ${connected?'ghost':'primary'}" id="cloud-auth-begin" ${off}>${connected?'重新授权':'连接'}</button>${connected?`<button type="button" class="jr-link" id="cloud-auth-disconnect" ${off}>断开</button>`:''}${known?'':`<button type="button" class="jr-link" id="cloud-auth-info" ${off}>重新查询</button>`}</td></tr></tbody></table></div>
        ${login?`<div class="adm-qr"><img id="cloud-auth-qr" alt="用阿里云盘 App 扫码授权" width="200" height="200"><button type="button" class="jr-btn" id="cloud-auth-check" ${off}>我已确认，检查状态</button></div>`:''}`;
      if(login)el.querySelector('#cloud-auth-qr').src=login.image;
    }
    const call=(operation,args={})=>store.call(operation,args,{signal:ctx.signal});
    const query=async()=>{info=null;info=await call('cloud.info');};
    async function act(run){
      if(busy)return;busy=true;render();
      try{await run();}catch(problem){if(!ctx.signal.aborted){note=problem.message;ctx.toast(problem.message);}}
      finally{busy=false;if(!ctx.signal.aborted)render();}
    }
    el.addEventListener('click',event=>{
      const button=event.target.closest('button');if(!button||button.disabled)return;
      if(button.id==='cloud-auth-info')act(async()=>{note='';await query();});
      if(button.id==='cloud-auth-begin')act(async()=>{login=await call('cloud.auth.begin');note='用阿里云盘 App 扫码并确认，然后点击检查状态。';});
      if(button.id==='cloud-auth-check')act(async()=>{const result=await call('cloud.auth.poll',{id:login.id});note=words[result.state]||'待确认';if(['CONFIRMED','EXPIRED','CANCELED'].includes(result.state))login=null;if(result.state==='CONFIRMED')await query();});
      if(button.id==='cloud-auth-disconnect')act(async()=>{await call('cloud.auth.disconnect');login=null;note='已断开。';await query();});
    },{signal:ctx.signal});
    act(query);
  }});

  if(store.production)registerAdminSection({id:'server-display',order:40,mount(el,ctx){
    el.className='adm-sec';
    el.innerHTML=`<div class="adm-head"><h2>服务器展示</h2></div>
      <table class="adm-tbl"><tbody><tr><td><div class="adm-name" id="anonymous-busy-label">未开通服务器显示匿名忙碌数据</div>
      <div class="adm-sub">关闭后显示本站的显卡读数，进程只显示「使用中」和显存。</div>
      <div class="adm-sub" data-anonymous-busy-status role="status"></div></td>
      <td class="adm-acts"><button type="button" class="adm-tog" role="switch" aria-labelledby="anonymous-busy-label" data-anonymous-busy hidden></button></td></tr></tbody></table>`;
    const toggle=el.querySelector('[data-anonymous-busy]'),status=el.querySelector('[data-anonymous-busy-status]');
    const value=()=>store.data?.anonymousBusyDisplay;
    let saving=false;
    function render(){
      const enabled=value();
      toggle.hidden=typeof enabled!=='boolean';
      toggle.setAttribute('aria-checked',String(enabled===true));
    }
    toggle.addEventListener('click',async()=>{
      const enabled=value();
      if(saving||typeof enabled!=='boolean')return;
      saving=true;toggle.setAttribute('aria-disabled','true');status.textContent='保存中…';
      try{
        await store.call('settings.anonymous-busy.set',{enabled:!enabled},{signal:ctx.signal});
        await changed(ctx);
        if(!ctx.signal.aborted)status.textContent='已保存。';
      }catch(problem){if(!ctx.signal.aborted)status.textContent=problem.message;}
      finally{saving=false;toggle.removeAttribute('aria-disabled');}
    },{signal:ctx.signal});
    render();ctx.subscribe(render);
  }});
}
