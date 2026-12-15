export function createConversationFeed({rpc,addMessage,renderMessage,currentId,onBusy,notify}) {
  let cid=null,cursor=0,generation=0,loading=false,offline=false,buffer=[],runs=new Map(),active=null,latestRun=null,legacyLoaded=false
  const status=document.getElementById('conversation-run-state')
  function setStatus(text,state='',canRetry=false){
    if(status.textContent!==text)status.textContent=text
    status.dataset.state=state
    const retry=document.getElementById('retry-conversation')
    if(!retry)return
    if(!canRetry&&document.activeElement===retry){status.tabIndex=-1;status.focus({preventScroll:true})}
    retry.hidden=!canRetry
  }
  function setLoading(value){const skeleton=document.getElementById('conversation-loading');if(skeleton)skeleton.hidden=!value;document.getElementById('messages').setAttribute('aria-busy',String(value))}
  function draftKey(id){return `agker.draft.${id}`}
  function saveDraft(id,text){if(!id)return;try{if(text)localStorage.setItem(draftKey(id),text);else localStorage.removeItem(draftKey(id))}catch{}}
  function readDraft(id){try{return localStorage.getItem(draftKey(id))||''}catch{return ''}}
  function ensureRun(note){let run=runs.get(note.runId);if(!run){run={id:note.runId,text:'',body:addMessage('assistant','等待 Agent 输出…'),terminal:false,cancelled:false};runs.set(note.runId,run);latestRun=note.runId}return run}
  function showTerminal(failed){setStatus(failed?'执行失败，历史已保存':'本回合已结束，历史已保存',failed?'error':'done')}
  function apply(note){
    if(note.conversationId!==cid||currentId()!==cid||!Number.isSafeInteger(note.seq)||note.seq<=cursor)return
    const feed=document.getElementById('messages'), top=feed.scrollTop
    const selection=document.getSelection()
    const reading=feed.contains(document.activeElement)||(selection&&!selection.isCollapsed&&feed.contains(selection.anchorNode))
    const follow=!reading&&feed.scrollHeight-top-feed.clientHeight<96
    const e=note.event||{}
    if(e.type==='user'){addMessage('user',e.text||e.message?.text||'')}
    else if(['started','text','tool','result','session','exited','completed','error','cancelled'].includes(e.type)){
      const run=ensureRun(note)
      // Replayed or late events must never mutate a finalized message or revive its run.
      if(run.terminal){cursor=note.seq;return}
      if(e.type==='started'){active=note.runId;if(!loading){onBusy(true);setStatus('执行中，关闭页面不会中止此回合','running')}}
      if(e.type==='text'){run.text+=e.delta||'';renderMessage(run.body,run.text,false)}
      if(e.type==='tool'){const list=run.body.parentElement.querySelector('.tool-events')||document.createElement('ol');list.className='tool-events';const item=document.createElement('li');item.textContent=`调用工具：${e.name||'未命名工具'}`;list.append(item);run.body.before(list)}
      if(e.type==='session')run.body.parentElement.dataset.resumable='true'
      if(e.type==='result'){run.error=e.isError===true;if(!run.text&&e.text){run.text=e.text;renderMessage(run.body,run.text,false)}}
      if(e.type==='completed'||e.type==='error'||e.type==='cancelled'){
        const cancelled=e.type==='cancelled'||e.status==='cancelled'
        const failed=!cancelled&&(e.type==='error'||e.failed===true||e.status==='failed'||e.isError===true||run.error)
        const text=cancelled?'本轮已停止':(e.message?.text||e.text||run.text)
        renderMessage(run.body,text||(failed?'Agent 未返回文本，请查看运行错误。':'Agent 未返回文本。'),true)
        run.terminal=true;run.failed=Boolean(failed);run.cancelled=Boolean(cancelled)
        if(failed)run.body.parentElement.dataset.failed='true'
        else delete run.body.parentElement.dataset.failed
        if(failed){const issue=document.createElement('p');issue.className='run-error';issue.textContent=typeof e.error==='string'?e.error:(e.error?.message||e.message?.error||'本回合执行失败，请检查 Agent 登录与模型配置。');run.body.after(issue)}
        if(!active||active===note.runId){active=null;if(!loading){onBusy(false);if(cancelled)setStatus('本轮已停止','done');else showTerminal(failed)}}
      }
    }
    cursor=note.seq
    feed.scrollTop=follow?feed.scrollHeight:top
  }
  function restoreStatus(snapshot){
    const latest=runs.get(latestRun)
    // Prefer already-applied live events to a watch snapshot taken before them.
    if(active&&runs.get(active)?.terminal!==true&&active!==snapshot?.id){onBusy(true);setStatus('执行中，已恢复实时输出','running');return}
    if(latest?.terminal&&(!snapshot||snapshot.id===latest.id||runs.has(snapshot.id))){active=null;onBusy(false);if(latest.cancelled)setStatus('本轮已停止','done');else showTerminal(latest.failed);return}
    if(snapshot?.status==='running') {active=snapshot.id;onBusy(true);setStatus('执行中，已恢复实时输出','running');return}
    active=null;onBusy(false)
    if(snapshot?.status==='interrupted')setStatus('服务重启中断了上一回合；记录已保留，请检查后重试','error')
    else if(snapshot?.status==='failed')showTerminal(true)
    else if(snapshot?.status==='completed')showTerminal(false)
    else if(snapshot?.status==='cancelled')setStatus('本轮已停止','done')
    else setStatus('就绪，发送消息开始一轮对话','ready')
  }
  async function load(id,{reconnect=false}={}){
    const version=++generation;const same=id===cid
    if(!same&&cid)void rpc('conversations.unwatch',{conversationId:cid}).catch(()=>{})
    cid=id;loading=true;offline=false;buffer=[];setLoading(true)
    if(!reconnect||!same){cursor=0;runs=new Map();active=null;latestRun=null;legacyLoaded=false;onBusy(false);document.getElementById('messages').querySelectorAll('.msg').forEach(node=>node.remove())}
    setStatus(reconnect?'正在恢复运行记录…':'正在读取会话…','loading')
    try{
      let page=await rpc('conversations.watch',{conversationId:id,afterSeq:cursor,limit:500})
      if(version!==generation||currentId()!==id)return
      if(!legacyLoaded){for(const message of page.legacyMessages||[])addMessage(message.role,message.text);legacyLoaded=true}
      while(true){
        const before=cursor
        for(const note of page.events||[])apply(note)
        if(!page.hasMore)break
        if(cursor<=before)throw new Error('运行事件分页没有推进，已停止恢复')
        page=await rpc('conversations.history',{conversationId:id,afterSeq:cursor,limit:500})
        if(version!==generation||currentId()!==id)return
      }
      loading=false;setLoading(false)
      for(const note of buffer.sort((a,b)=>a.seq-b.seq))apply(note)
      buffer=[]
      // A send acceptance can arrive while an older idle watch response is pending.
      // If this watch contains no events for that run yet, retain the accepted busy state.
      restoreStatus(page.run)
      document.getElementById('welcome-state').hidden=document.getElementById('messages').querySelectorAll('.msg').length>0
    }catch(error){if(version===generation&&currentId()===id){loading=false;setLoading(false);setStatus(`恢复失败：${error.message}`,'error',true);notify(`会话读取失败：${error.message}`);throw error}}
  }
  function event(note){if(offline||note.conversationId!==cid||currentId()!==cid)return;if(loading)buffer.push(note);else apply(note)}
  function disconnected(){if(!cid)return;offline=true;++generation;loading=false;buffer=[];setLoading(false);setStatus('连接中断，运行状态待确认；重新连接后补回记录','disconnected',true)}
  function accepted(result){if(offline||result.conversationId!==cid||currentId()!==cid||runs.get(result.runId)?.terminal||(active&&active!==result.runId))return;active=result.runId;onBusy(true);setStatus('执行中，关闭页面不会中止此回合','running')}
  let stopping=false
  async function stop(){
    if(stopping||!active||!cid)return
    const runId=active,conversationId=cid
    stopping=true
    const stopButton=document.getElementById('stop')
    if(stopButton)stopButton.disabled=true
    let requestAccepted=false
    try{
      const result=await rpc('chat.stop',{conversationId,runId})
      requestAccepted=true
      if(conversationId!==cid||runId!==active)return
      if(result?.signalDelivery==='delivered')setStatus('已请求停止，等待 Agent 退出','stopping')
      else if(result?.signalDelivery==='pending-attach')setStatus('已记录停止请求，等待运行句柄连接；不代表进程已退出','stopping')
      else if(result?.signalDelivery==='already-requested')setStatus('本轮已停止','stopping')
      else if(result?.signalDelivery==='not-available')setStatus('已记录停止请求；本网关暂无可发送的停止信号','stopping')
      else notify('停止请求响应无法识别')
    }catch(error){notify(error.message)}
    finally{
      stopping=false
      if(!requestAccepted&&stopButton&&cid===conversationId&&active===runId)stopButton.disabled=false
    }
  }
  function clear(){if(cid)void rpc('conversations.unwatch',{conversationId:cid}).catch(()=>{});++generation;cid=null;cursor=0;runs=new Map();buffer=[];loading=false;active=null;latestRun=null;legacyLoaded=false;setLoading(false);onBusy(false);setStatus('选择会话查看运行记录')}
  return {load,event,disconnected,accepted,stop,saveDraft,readDraft,clear}
}
