import { trapFocus } from './lib/dialog.js?v=20261212ui1'
const LABELS = {pending:'待规划',awaiting_approval:'待批准',ready:'可执行',running:'执行中',review:'待验收',done:'已验收',failed:'失败',rejected:'未批准',cancelled:'已取消'}
const GROUPS = [['pending','待规划'],['awaiting_approval','待批准'],['ready','可执行'],['running','执行中'],['review','待验收'],['done','已验收']]
const date = value => new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value).toLocaleString()
const el = (tag, text, className) => { const node=document.createElement(tag); if(text!==undefined)node.textContent=text; if(className)node.className=className; return node }

function explainText(result, task, tasks){
  if(!result||typeof result!=='object'||Array.isArray(result)||result.taskId!==task.id||typeof result.status!=='string'||!Object.hasOwn(LABELS,result.status))return null
  const {status,storeStartable,reason,blockedDependencies,missingProjectId}=result
  if(status!==task.status)return '预检状态与任务详情不一致，暂无法确认。请刷新后重试。'
  const validId=id=>typeof id==='string'&&id.trim().length>0
  if(!Array.isArray(blockedDependencies)||!blockedDependencies.every(validId))return null
  if(storeStartable===true){
    return status==='ready'&&reason===null&&!blockedDependencies.length&&missingProjectId===null
      ? '仅存储条件满足；不代表 CLI 已安装、认证通过或模型就绪。' : null
  }
  if(storeStartable!==false)return null
  if(reason==='dependencies_not_done'&&status==='ready'&&blockedDependencies.length&&missingProjectId===null){
    const names=blockedDependencies.map(id=>{
      const title=tasks.find(task=>task.id===id)?.title
      return (typeof title==='string'&&title.trim())||id
    })
    return `无法启动：前置任务尚未验收或已不可用：${names.join('、')}。`
  }
  if(blockedDependencies.length)return null
  if(reason==='project_reference_missing'&&status==='ready'&&validId(missingProjectId))return `无法启动：绑定的项目不存在（${missingProjectId}）。`
  if(missingProjectId!==null)return null
  if(reason==='status_not_ready'&&status!=='ready')return `无法启动：任务当前为「${LABELS[status]}」，尚不处于可执行状态。`
  if(reason==='no_approved_plan'&&status==='ready')return '无法启动：没有已批准的执行计划。'
  return null
}

export function createTaskBoard(board, rpc, notify, openConversation, {onConversationsChanged=()=>{}, currentConversationId=()=>null} = {}) {
  let tasks=[], selected=null, refreshId=0, opener=null, dirty=false, optionCache=null
  let session=0, editVersion=0, currentTask=null, explainRequest=0
  const pendingActions=new Set()
  const focusKey=node=>node?.dataset.action||node?.id
  const busy=()=>pendingActions.has(selected)
  function restoreFocus(key){
    if(!key||!dialog.open)return
    const node=[...dialog.querySelectorAll('[id],[data-action]')].find(node=>focusKey(node)===key)
    if(node&&!node.disabled&&node.getClientRects().length)node.focus()
    else $('task-detail-title').focus()
  }
  function lockControls(){
    for(const control of dialog.querySelectorAll('input,textarea,select,button:not(#task-detail-close):not(#task-detail-retry)')){
      control.disabled=busy()||!currentTask||Boolean(control.closest('#task-edit')&&currentTask.status!=='pending')
    }
  }
  const detailCache=new Map()
  const exceptions=el('details',undefined,'task-exceptions');exceptions.hidden=true;board.after(exceptions)
  const dialog=el('dialog',undefined,'task-detail')
  dialog.setAttribute('aria-labelledby','task-detail-title')
  dialog.innerHTML=`<header class="task-detail-head"><div><span id="task-detail-status" class="task-state"></span><h2 id="task-detail-title" tabindex="-1">任务详情</h2></div><button type="button" id="task-detail-close" aria-label="关闭任务详情" autofocus>关闭</button></header>
  <div class="task-detail-body"><p id="task-feedback" role="status" tabindex="-1"></p><button id="task-detail-retry" type="button" hidden>重新读取任务</button><div id="task-detail-content" hidden><p class="task-scope-note">批准的是此任务的执行计划，不代表批准 Agent 后续的所有工具操作。</p><form id="task-edit"><label>任务标题<input id="task-edit-title" required maxlength="500"></label><label>要求与验收标准<textarea id="task-edit-description" rows="4" maxlength="20000" placeholder="说明需要交付什么，以及如何判断完成。"></textarea></label><div class="task-field-pair"><label>执行者<select id="task-edit-agent"></select></label><label>项目<select id="task-edit-project"><option value="">未绑定项目</option></select></label></div><fieldset id="task-dependencies"><legend>前置任务</legend></fieldset><div class="task-edit-actions"><span id="task-save-note">仅规划阶段可编辑；更改要求后需重新批准。</span><button type="submit" id="task-edit-save">保存要求</button></div></form>
  <section class="task-plan-section"><h3 id="task-plan-heading">执行计划</h3><textarea aria-labelledby="task-plan-heading" id="task-plan" rows="4" maxlength="20000" placeholder="列出准备采取的步骤、改动范围和验证方法。"></textarea><p id="task-plan-note" class="field-caption"></p></section>
  <section><h3 id="task-reason-heading">审批与验收意见</h3><textarea aria-labelledby="task-reason-heading" id="task-reason" rows="2" maxlength="4000" placeholder="拒绝或要求重做时必须说明原因。"></textarea><p id="task-reason-note" class="field-caption">拒绝计划、要求重做及取消任务均须填写原因；批准和验收意见可选。</p><div id="task-detail-actions" class="task-detail-actions"></div></section>
  <section aria-labelledby="task-explain-heading"><h3 id="task-explain-heading">启动预检</h3><p class="field-caption">只检查已保存的任务条件，结果仅供参考；开始执行时由服务端重新判定。</p><p id="task-explain-result" role="status" class="field-caption"></p><button id="task-explain-refresh" type="button">刷新启动预检</button></section>
  <section class="task-conversations" aria-labelledby="task-conversations-heading"><h3 id="task-conversations-heading">任务会话</h3><p id="task-conversations-note" class="field-caption">讨论与每次执行分别保留，重做不会覆盖旧会话。</p><div id="task-conversation-actions"></div><ul id="task-conversations"></ul></section>
  <section class="task-history"><h3>操作记录</h3><ol id="task-history"></ol></section></div></div>`
  document.body.append(dialog)
  trapFocus(dialog)
  const $=id=>dialog.querySelector(`#${id}`)
  const explainResult=$('task-explain-result')
  function invalidateExplain(text='任务条件可能已变化，请刷新启动预检。'){
    explainRequest++
    explainResult.textContent=text
  }
  async function refreshExplain(){
    if(!dialog.open||!currentTask||busy())return
    const task=currentTask, expected=session, request=++explainRequest, conversation=currentConversationId()
    const stillCurrent=()=>dialog.open&&selected===task.id&&session===expected&&request===explainRequest
    explainResult.textContent='正在读取启动预检…'
    let result, failed=false
    try{result=await rpc('tasks.explain',{id:task.id})}catch{failed=true}
    if(!stillCurrent())return
    if(currentConversationId()!==conversation){invalidateExplain('会话已切换，请刷新启动预检。');return}
    if(failed){explainResult.textContent='启动预检读取失败，暂无法确认。请重试。';return}
    explainResult.textContent=explainText(result,task,tasks)||'启动预检返回的信息无法识别，暂无法确认。请重试。'
  }
  $('task-explain-refresh').onclick=refreshExplain
  dialog.addEventListener('cancel',event=>{if(dirty&&!window.confirm('关闭将放弃未保存的任务更改，继续吗？'))event.preventDefault()})
  dialog.addEventListener('input',event=>{dirty=true;editVersion++;event.target.removeAttribute('aria-invalid')})
  $('task-detail-close').onclick=()=>{if(!dirty||window.confirm('关闭将放弃未保存的任务更改，继续吗？'))dialog.close()}
  dialog.addEventListener('close',()=>{
    // Native close is queued: a new dialog session or an explicit focus move
    // outside it may already have happened since open became false.
    if(dialog.open)return
    invalidateExplain('')
    selected=null;currentTask=null;dirty=false;session++
    if(document.activeElement!==document.body&&!dialog.contains(document.activeElement))return
    const target=[board,exceptions].flatMap(root=>[...root.querySelectorAll('.card button')]).find(button=>button.closest('.card').dataset.id===opener?.id&&button.dataset.cardControl===opener?.control)
    if(target){if(exceptions.contains(target))exceptions.open=true;target.focus()}
    else if(opener?.node?.isConnected)opener.node.focus()
    else{board.tabIndex=-1;board.focus()}
  })
  const feedback=(text,error=false)=>{
    const node=$('task-feedback');node.setAttribute('role',error?'alert':'status');node.setAttribute('aria-live',error?'assertive':'polite');node.textContent=text;node.dataset.error=String(error)
  }
  for(const [id,note]of [['task-edit-title','task-save-note'],['task-plan','task-plan-note'],['task-reason','task-reason-note']])$(id).setAttribute('aria-describedby',`${note} task-feedback`)
  async function action(method,params={}) {
    if(busy()||!selected||!currentTask)return
    const id=selected, expected=session, focused=focusKey(document.activeElement)
    invalidateExplain()
    pendingActions.add(id);editVersion++;lockControls();feedback('正在处理…');$('task-detail-content').setAttribute('aria-busy','true')
    try{
      await rpc(method,{id,...params})
      if(selected===id&&session===expected){dirty=false;editVersion++;$('task-reason').value='';await load(id);feedback('操作已保存')}
      await refresh()
      void onConversationsChanged()
    }catch(error){
      if(selected===id&&session===expected){
        pendingActions.delete(id);lockControls();feedback(error.message,true)
        const field=['tasks.reject','tasks.rework','tasks.cancel'].includes(method)&&!params.reason?'task-reason':method==='tasks.submitPlan'&&!params.plan?'task-plan':null
        if(field){$(field).setAttribute('aria-invalid','true');restoreFocus(field)}
        else restoreFocus('task-feedback')
      }
    }finally{
      pendingActions.delete(id)
      if(selected===id&&session===expected){lockControls();$('task-detail-content').removeAttribute('aria-busy');if(document.activeElement===document.body||document.activeElement===dialog||document.activeElement.disabled)restoreFocus(focused)}
    }
  }
  function button(text,method,params,primary=false){const b=el('button',text,primary?'primary':'');b.type='button';b.dataset.action=method;b.onclick=()=>action(method,typeof params==='function'?params():params);return b}
  function enterConversation(conversation){
    if(dirty&&!window.confirm('打开会话将放弃未保存的任务更改，继续吗？'))return
    dialog.close();openConversation(conversation.id,conversation.title,conversation.agent)
  }
  async function startDiscussion(){
    if(busy()||!currentTask)return
    if(dirty&&!window.confirm('开始讨论将放弃未保存的任务更改，继续吗？'))return
    const task=currentTask,expected=session
    pendingActions.add(task.id);lockControls();feedback('正在创建任务讨论…')
    try{
      const conversation=await rpc('conversations.create',{taskId:task.id,title:`${task.title} · 讨论`,agent:task.agent||'claude'})
      void onConversationsChanged()
      if(selected===task.id&&session===expected){dirty=false;enterConversation(conversation)}
    }catch(error){if(selected===task.id&&session===expected)feedback(error.message,true)}
    finally{pendingActions.delete(task.id);if(selected===task.id&&session===expected)lockControls()}
  }
  function renderConversations(task,page,conversations,error){
    const actions=$('task-conversation-actions');actions.replaceChildren()
    const create=el('button','开始任务讨论');create.type='button';create.dataset.action='task-discussion-create';create.onclick=()=>void startDiscussion();actions.append(create)
    const list=$('task-conversations');list.replaceChildren()
    if(error){
      const row=el('li',`任务会话读取失败：${error}`);const retry=el('button','重试会话关联');retry.type='button';retry.dataset.action='task-conversations-retry';retry.onclick=()=>void refreshConversations(task.id);row.append(retry);list.append(row);return
    }
    const byId=new Map(conversations.map(conversation=>[conversation.id,conversation]))
    const links=page.links.filter(link=>link.taskId===task.id).sort((a,b)=>a.createdAt-b.createdAt)
    let attempt=0
    for(const link of links){
      const row=el('li');row.dataset.conversationId=link.conversationId;row.dataset.kind=link.kind;if(link.runId)row.dataset.runId=link.runId
      const conversation=byId.get(link.conversationId)
      const label=link.kind==='execution'?`执行 ${++attempt}`:'任务讨论'
      if(conversation&&link.conversationExists){
        const view=el('button',`${label}：${conversation.title}${conversation.archived?'（已归档）':''}`);view.type='button';view.dataset.action=`task-conversation-${link.kind}-${link.runId||link.conversationId}`
        if(conversation.id===currentConversationId())view.setAttribute('aria-current','true')
        view.onclick=()=>enterConversation(conversation);row.append(view)
      }else row.append(el('span',`${label}：会话已不可用`))
      if(link.runId)row.append(el('p',`运行标识：${link.runId}`,'field-caption'))
      list.append(row)
    }
    if(!links.length)list.append(el('li','暂无关联会话。可先讨论任务；执行仍须提交并批准计划。','field-caption'))
  }
  async function refreshConversations(id){
    const expected=session
    const [page,conversations]=await Promise.all([rpc('tasks.conversations',{taskId:id}),rpc('conversations.list',{})]).catch(error=>[{links:[],error:error.message},[]])
    if(selected!==id||session!==expected||!currentTask)return
    const focused=focusKey(document.activeElement)
    renderConversations(currentTask,page,conversations,page.error);lockControls();restoreFocus(focused)
  }
  async function load(id,keepFeedback=false){
    const expected=session, version=editVersion
    const task=await rpc('tasks.get',{id});detailCache.set(id,task);if(selected!==id||session!==expected)return
    const [[projects,agents],association]=await Promise.all([
      optionCache||Promise.all([rpc('projects.list',{}),rpc('agents.list',{})]),
      Promise.all([rpc('tasks.conversations',{taskId:id}),rpc('conversations.list',{})]).then(([page,conversations])=>({page,conversations})).catch(error=>({page:{links:[]},conversations:[],error:error.message})),
    ]);optionCache=[projects,agents]
    if(selected!==id||session!==expected||editVersion!==version)return
    const focused=dialog.contains(document.activeElement)?focusKey(document.activeElement):null
    if(currentTask&&(currentTask.status!==task.status||currentTask.updated_at!==task.updated_at))invalidateExplain()
    currentTask=task
    $('task-detail-content').hidden=false;$('task-detail-retry').hidden=true
    $('task-detail-title').textContent=task.title
    $('task-detail-status').textContent=LABELS[task.status]||task.status
    $('task-detail-status').dataset.status=task.status
    $('task-edit-title').value=task.title
    $('task-edit-description').value=task.description||''
    const editable=task.status==='pending'
    const agentSelect=$('task-edit-agent');agentSelect.replaceChildren()
    const usable=agents.filter(a=>a.capabilities?.conversationAdapter)
    for(const a of usable)agentSelect.add(new Option(a.id+(a.installed?'':'（未安装）'),a.id))
    if(!usable.some(a=>a.id===(task.agent||'claude')))agentSelect.add(new Option(task.agent||'claude',task.agent||'claude'))
    agentSelect.value=task.agent||'claude'
    const projectSelect=$('task-edit-project');projectSelect.replaceChildren(new Option('未绑定项目',''))
    for(const project of projects)projectSelect.add(new Option(project.name,project.id))
    projectSelect.value=task.project_id||''
    const deps=$('task-dependencies');deps.replaceChildren(el('legend','前置任务'))
    for(const item of tasks.filter(item=>item.id!==id)){
      const label=el('label',undefined,'task-dependency');const check=el('input');check.type='checkbox';check.value=item.id;check.checked=(task.dependencies||[]).includes(item.id);check.disabled=!editable
      label.append(check,document.createTextNode(`${item.title}（${LABELS[item.status]||item.status}）`));deps.append(label)
    }
    if(tasks.length<=1)deps.append(el('p','暂无其他任务；创建后可选择。','field-caption'))
    for(const control of $('task-edit').querySelectorAll('input,textarea,select,button'))control.disabled=!editable||busy()
    $('task-save-note').textContent=editable?'前置任务须全部验收后才能执行。':'要求已锁定；要求重做后可重新编辑。'
    $('task-plan').disabled=busy();$('task-reason').disabled=busy()
    $('task-plan').value=task.plan||'';$('task-plan').readOnly=!editable
    $('task-plan-note').textContent=editable?'保存要求后提交计划，批准前不会启动 Agent。':'已提交的计划在本轮审批和执行中保持不变。'
    const actions=$('task-detail-actions');actions.replaceChildren()
    const reason=()=>({reason:$('task-reason').value.trim()})
    const note=()=>({note:$('task-reason').value.trim()})
    if(task.status==='pending')actions.append(button('提交计划','tasks.submitPlan',()=>({plan:$('task-plan').value.trim()}),true))
    if(task.status==='awaiting_approval')actions.append(button('批准计划','tasks.approve',note,true),button('拒绝计划','tasks.reject',reason))
    if(task.status==='ready')actions.append(button('开始执行','tasks.run',{},true))
    if(task.status==='review')actions.append(button('验收通过','tasks.accept',note,true))
    if(['review','failed','rejected'].includes(task.status))actions.append(button('要求重做','tasks.rework',reason))
    if(['pending','awaiting_approval','ready','review'].includes(task.status))actions.append(button('取消任务','tasks.cancel',reason))
    if(task.status==='running')actions.append(el('p','正在执行。结果就绪后会进入待验收；此处不会中止未受管的进程。','field-caption'))
    renderConversations(task,association.page,association.conversations,association.error)
    const history=$('task-history');history.replaceChildren()
    for(const event of task.events||[]){const row=el('li');const top=el('div',undefined,'task-event-top');const status=event.to_status?LABELS[event.to_status]||event.to_status:event.kind;top.append(el('strong',status),el('time',date(event.created_at)));row.append(top);if(event.note)row.append(el('p',event.note));history.append(row)}
    if(!history.children.length)history.append(el('li','暂无操作记录'))
    lockControls()
    if(!keepFeedback){feedback('');for(const control of dialog.querySelectorAll('[aria-invalid]'))control.removeAttribute('aria-invalid')}
    if(focused&&(!document.activeElement.isConnected||focusKey(document.activeElement)!==focused))restoreFocus(focused)
  }
  async function open(id){
    if(!dialog.open){const node=document.activeElement;opener={node,id:node.closest?.('.card')?.dataset.id,control:node.dataset.cardControl}}
    const expected=++session
    selected=id;currentTask=null;dirty=false;editVersion++;invalidateExplain('正在读取任务详情…');feedback('正在读取…')
    $('task-detail-title').textContent='任务详情';$('task-detail-status').textContent='';delete $('task-detail-status').dataset.status
    $('task-detail-content').hidden=true;$('task-detail-retry').hidden=true
    dialog.setAttribute('aria-busy','true');lockControls();$('task-detail-actions').replaceChildren()
    if(!dialog.open)dialog.showModal()
    try{
      await load(id)
      if(dialog.open&&selected===id&&session===expected)void refreshExplain()
    }catch(error){if(selected===id&&session===expected){feedback(error.message,true);$('task-detail-retry').hidden=false}}
    finally{if(selected===id&&session===expected)dialog.removeAttribute('aria-busy')}
  }
  $('task-detail-retry').onclick=()=>open(selected)
  function card(task){
    const card=el('article',undefined,'card');card.dataset.id=task.id
    const title=el('button',task.title,'task-card-title');title.type='button';title.dataset.cardControl='title';title.onclick=()=>open(task.id)
    const state=el('span',LABELS[task.status]||task.status,'task-state');state.dataset.status=task.status;card.append(state,title)
    if(task.description)card.append(el('p',task.description,'task-card-description'))
    const dependencies=task.dependencies||[]
    card.append(el('div',`${task.agent||'claude'}${task.parent_id?' / 子任务':''} · ${dependencies.length} 项依赖`,'task-card-meta'))
    if(dependencies.length)card.append(el('p',dependencies.map(id=>tasks.find(t=>t.id===id)?.title||id).join('、'),'task-card-meta'))
    const latest=task.events?.at(-1)
    card.append(el('p',latest?`${LABELS[latest.to_status]||latest.kind}${latest.note?'：'+latest.note:''}`:`更新于 ${date(task.updated_at)}`,'task-card-event'))
    const details=el('button','查看详情');details.type='button';details.dataset.cardControl='details';details.setAttribute('aria-label',`查看详情：${task.title}`);details.onclick=()=>open(task.id);card.append(details);return card
  }
  function drawBoard(){
    // Preserve focus through periodic refresh instead of dropping keyboard users to body.
    const active=document.activeElement, inBoard=board.contains(active)||exceptions.contains(active)
    const focused=inBoard?active.closest?.('.card')?.dataset.id:null, control=active.dataset.cardControl
    const summaryFocused=active===exceptions.querySelector('summary'), wasOpen=exceptions.open
    board.replaceChildren()
    for(const [key,label]of GROUPS){const column=el('section',undefined,'col');column.dataset.status=key;const matches=tasks.filter(t=>t.status===key);const heading=el('h3',label);heading.dataset.count=matches.length;column.append(heading)
      for(const task of matches)column.append(card({...task,...detailCache.get(task.id),status:task.status,title:task.title}))
      if(!matches.length)column.append(el('p','暂无任务','task-column-empty'));board.append(column)
    }
    const other=tasks.filter(t=>!GROUPS.some(([key])=>key===t.status));exceptions.hidden=!other.length
    exceptions.replaceChildren(el('summary',`失败、拒绝与取消（${other.length}）`));const list=el('div',undefined,'task-exception-list');for(const task of other)list.append(card({...task,...detailCache.get(task.id),status:task.status}));exceptions.append(list)
    exceptions.open=wasOpen
    if(summaryFocused&&!exceptions.hidden)exceptions.querySelector('summary').focus({preventScroll:true})
    if(focused){const target=[board,exceptions].flatMap(root=>[...root.querySelectorAll('.card button')]).find(button=>button.closest('.card').dataset.id===focused&&button.dataset.cardControl===control);if(target){if(exceptions.contains(target))exceptions.open=true;target.focus({preventScroll:true})}else{board.tabIndex=-1;board.focus({preventScroll:true})}}
  }
  async function refresh(){
    const rid=++refreshId
    try{
      const list=await rpc('tasks.list',{});if(rid!==refreshId)return;tasks=list;drawBoard()
      const pending=tasks.filter(t=>detailCache.get(t.id)?.updated_at!==t.updated_at||detailCache.get(t.id)?.status!==t.status)
      for(let start=0;start<pending.length;start+=6){await Promise.all(pending.slice(start,start+6).map(async task=>{try{const detail=await rpc('tasks.get',{id:task.id});if(rid===refreshId)detailCache.set(task.id,detail)}catch{}}));if(rid!==refreshId)return}
      drawBoard()
      if(selected&&dialog.open&&!busy()&&!dirty&&currentTask)await load(selected,true)
    }catch(error){if(rid===refreshId)notify(`任务读取失败：${error.message}`)}
  }
  $('task-edit').onsubmit=async event=>{event.preventDefault();if(!selected||busy())return;const dependencies=[...$('task-dependencies').querySelectorAll('input:checked')].map(input=>input.value);await action('tasks.update',{title:$('task-edit-title').value.trim(),description:$('task-edit-description').value,agent:$('task-edit-agent').value,projectId:$('task-edit-project').value||null,dependencies})}
  return {refresh,open}
}
