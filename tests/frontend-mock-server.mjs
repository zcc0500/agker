// UI-only loopback fixture. No real database, CLI, credentials or NAS connection.
import http from 'node:http'
import {requireConversationAgent} from './conversation-gate.mjs'
import {readFile} from 'node:fs/promises'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {createRequire} from 'node:module'
const require=createRequire(import.meta.url)
let WebSocketServer
if(process.env.AGKER_WS_MODULE) ({WebSocketServer}=require(process.env.AGKER_WS_MODULE))
else { try { ({WebSocketServer}=require('ws')) } catch { WebSocketServer=require(path.join(path.dirname(require.resolve(process.env.AGKER_PLAYWRIGHT_MODULE || 'playwright')), '../playwright-core/lib/utilsBundle.js')).wsServer } }
const base=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
const dist=path.resolve(process.env.AGKER_TEST_PUBLIC||path.join(base,'dist')), port=Number(process.env.AGKER_TEST_PORT||18598)
let sequence=1, settings={palette:'terracotta',mode:'system',density:'comfortable',fontScale:1}
const conversations=[
  {id:'alpha',title:'Rust 接口检查',agent:'claude',created_at:Date.now()-86400000,updated_at:Date.now()-180000,archived:false},
  {id:'beta',title:'界面布局评审',agent:'codex',created_at:Date.now()-86400000,updated_at:Date.now()-7200000,archived:false},
  {id:'archive',title:'已完成的发布记录',agent:'claude',created_at:Date.now()-86400000*8,updated_at:Date.now()-86400000*8,archived:true},
]
const messages=new Map([['alpha',[{id:'u1',role:'user',text:'检查消息显示，并列出后续需要人工确认的步骤。',created_at:Date.now()-240000},{id:'a1',role:'assistant',agent:'claude',text:'## 接口与消息检查\n\n消息按角色显示，代码保持原始缩进。以下是本次检查范围：\n\n- **会话历史**：已读取持久化事件\n- **模型连接**：密钥不会返回浏览器\n- **任务执行**：计划批准后才能启动\n\n```rust\nfn main() {\n    println!("Ready for review");\n}\n```\n\n下一步请打开任务板，确认计划与验收标准。',created_at:Date.now()-180000}]],['beta',[]],['archive',[]]])
const events=new Map(), runs=new Map(), observed=[], binding=new Map([['alpha','p1'],['beta','p1']])
const skills=[]
const projects=[{id:'p1',name:'Agker 演示项目',path:'/fixture/workspaces/agker'}]
const agents=[{id:'claude',installed:true,version:'2.1.0-fixture',installable:true,capabilities:{installAdapter:true,detectionAdapter:true,conversationAdapter:true,thirdPartyProviderAdapter:true,protocol:'claude-stream-json'}},{id:'codex',installed:true,version:'0.1-fixture',installable:true,capabilities:{installAdapter:true,detectionAdapter:true,conversationAdapter:true,thirdPartyProviderAdapter:true,protocol:'codex-jsonl'}},{id:'pi',installed:false,installable:false,capabilities:{installAdapter:true,detectionAdapter:true,conversationAdapter:false,thirdPartyProviderAdapter:false,protocol:'pi-rpc-unimplemented'}}]
function makeTask(title,status='pending') {return {id:`task-${sequence++}`,title,status,agent:'claude',parent_id:null,created_at:Date.now(),updated_at:Date.now(),description:'仅测试夹具：检查结果，人工验收后完成。',project_id:'p1',plan:status==='pending'?null:'读取接口，检查输入边界，运行本地验证。',dependencies:[],events:[{kind:'created',to_status:status,note:'任务已登记',created_at:Date.now()}],conversation_id:null}}
const taskConversationLinks=[]
const tasks=[makeTask('梳理接口输入边界'),makeTask('确认文件预览方案','awaiting_approval'),makeTask('验证会话事件补播','ready'),makeTask('运行本地回归检查','running'),makeTask('审查工作区只读差异','review'),makeTask('校验密钥不回传','done'),makeTask('检查失败的安装记录','failed')]
tasks[1].dependencies=[tasks[5].id]
let provider={baseUrl:'https://fixture.invalid/v1',upstreamKind:'openai_chat',hasKey:true,enabled:true,proxy:'http://127.0.0.1:0'}
// Synthetic model catalog: UI contract coverage only, not provider connectivity proof.
const providers=[{id:'fixture-provider',name:'本地夹具服务商',baseUrl:'https://fixture.invalid/v1',upstreamKind:'openai_chat',hasKey:true,enabled:true}]
const agentModels=[]
const files=new Map([['README.md','# 示例工作区\n\n这是本地测试夹具，不是真实 NAS 文件。\n\n- 文件预览使用安全 Markdown\n- Git 差异仅供读取'],['src/main.rs','fn main() { println!("fixture"); }']])
const server=http.createServer(async(req,res)=>{
  const url=new URL(req.url,`http://127.0.0.1:${port}`)
  res.setHeader('Cache-Control','no-store')
  if(url.pathname==='/session'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({token:'fixture-only-token',protocol_version:1}));return}
  if(url.pathname==='/health'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({ok:true,core:{protocol_version:1}}));return}
  if(url.pathname==='/__test'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({observed,settings}));return}
  const isTest=url.pathname.startsWith('/tests/')
  const relative=isTest?'.'+url.pathname:'.'+(url.pathname==='/'?'/index.html':url.pathname.replace(/^\/dist\//,'/'))
  const filename=path.resolve(isTest?base:dist,relative)
  if(!filename.startsWith(dist+path.sep)&&!filename.startsWith(path.join(base,'tests')+path.sep)){res.writeHead(403);res.end();return}
  try {let content=await readFile(filename);res.setHeader('Content-Type',({'.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.mjs':'text/javascript; charset=utf-8'})[path.extname(filename)]||'application/octet-stream')
    if(filename.endsWith('index.html'))content=Buffer.from(content.toString().replace('</head>',`<script>window.fixtureErrors=[];window.addEventListener('error',e=>window.fixtureErrors.push(e.message));const originalCreateObjectURL=URL.createObjectURL.bind(URL);URL.createObjectURL=blob=>{window.fixtureExport=blob;return originalCreateObjectURL(blob)};</script></head>`))
    res.end(content)
  }catch{res.writeHead(404);res.end('not found')}
})
const wss=new WebSocketServer({server,path:'/rpc'})
wss.on('connection',socket=>socket.on('message',raw=>{
  const {id,method,params:p={}}=JSON.parse(raw)
  observed.push({method,conversationId:p.conversationId,id:p.id,query:p.query,confirm:p.confirm,tokenAttached:Boolean(p.token)})
  const reply=result=>{if(socket.readyState===1)socket.send(JSON.stringify({jsonrpc:'2.0',id,result}))}
  const fail=(message,code=-32602)=>{if(socket.readyState===1)socket.send(JSON.stringify({jsonrpc:'2.0',id,error:{code,message}}))}
  const conv=()=>conversations.find(c=>c.id===p.id), task=()=>tasks.find(t=>t.id===p.id)
  const transition=(t,status,note)=>{t.status=status;t.updated_at=Date.now();t.events.push({kind:method,to_status:status,note:note||'状态已更新',created_at:Date.now()})}
  const note=(cid,runId,event)=>{const list=events.get(cid)||[];const n={conversationId:cid,runId,seq:list.length+1,event};list.push(n);events.set(cid,list);for(const s of wss.clients)if(s.readyState===1)s.send(JSON.stringify({jsonrpc:'2.0',method:'chat.event',params:n}))}
  if(method!=='agents.list'&&p.token!=='fixture-only-token'){fail('session token required',-32010);return}
  try {switch(method){
    case 'agents.list':reply(process.env.AGKER_TEST_NO_CHAT_AGENTS==='1'?agents.map(agent=>({...agent,installed:false})):agents);break
    case 'settings.get':reply({settings});break
    case 'settings.set':settings={...settings,...p.settings};reply({settings});break
    case 'conversations.list':reply(conversations);break
    case 'conversations.search':reply({results:conversations.filter(c=>(c.title+' '+(messages.get(c.id)||[]).map(m=>m.text).join(' ')).includes(p.query)).map(c=>({...c,snippet:(messages.get(c.id)||[]).at(-1)?.text.slice(0,70)||''}))});break
    case 'conversations.rename':if(!conv())throw Error('conversation not found');if(!p.title?.trim()||p.title.trim().length>200)throw Error('title must contain 1..200 characters');conv().title=p.title.trim();reply({conversation:conv()});break
    case 'conversations.archive':if(!conv())throw Error('conversation not found');conv().archived=p.archived;reply({conversation:conv()});break
    case 'conversations.delete':if(!conv())throw Error('conversation not found');if(!p.confirm)throw Error('confirmation required');if(runs.get(p.id)?.status==='running')throw Error('运行中的会话不能删除');conversations.splice(conversations.indexOf(conv()),1);messages.delete(p.id);reply({ok:true});break
    case 'conversations.create':{if(p.taskId&&!tasks.some(t=>t.id===p.taskId))throw Error('task not found');requireConversationAgent(process.env.AGKER_TEST_NO_CHAT_AGENTS==='1'?agents.map(a=>({...a,installed:false})):agents,p.agent);const c={id:`conversation-${sequence++}`,title:p.title,agent:p.agent,archived:false,created_at:Date.now(),updated_at:Date.now()};conversations.unshift(c);messages.set(c.id,[]);if(p.taskId)taskConversationLinks.push({taskId:p.taskId,conversationId:c.id,runId:null,kind:'discussion',source:'explicit',createdAt:c.created_at,conversationExists:true});reply(c);break}
    case 'conversations.configuration':reply({conversationId:p.conversationId,projectId:binding.get(p.conversationId)||null,projectPath:binding.has(p.conversationId)?projects[0].path:null});break
    case 'conversations.setProject':if(p.projectId)binding.set(p.conversationId,p.projectId);else binding.delete(p.conversationId);reply({conversationId:p.conversationId,projectId:p.projectId||null,projectPath:p.projectId?projects[0].path:null});break
    case 'conversations.watch':case 'conversations.history':case 'conversations.run':{const list=events.get(p.conversationId)||[];reply({events:list.filter(e=>e.seq>(p.afterSeq||0)),legacyMessages:(p.afterSeq||0)===0?messages.get(p.conversationId)||[]:[],hasMore:false,nextSeq:list.length,run:runs.get(p.conversationId)||null});break}
    case 'conversations.unwatch':reply({ok:true});break
    case 'messages.list':reply(messages.get(p.conversationId)||[]);break
    case 'chat.stop':{const run=runs.get(p.conversationId);if(!run||run.id!==p.runId)throw Error('run not found');if(run.status==='running'){run.status='cancelled';note(p.conversationId,p.runId,{type:'cancelled',status:'cancelled',text:'cancelled by user',error:'cancelled by user',code:-1});reply({cancelRecorded:true,runStatus:'cancelled',signalRequested:true,signalDelivery:'delivered'})}else if(run.status==='cancelled')reply({cancelRecorded:false,runStatus:'cancelled',signalRequested:false,signalDelivery:'not-available'});else reply({cancelRecorded:false,runStatus:run.status,signalRequested:false,signalDelivery:'not-available'});break}
    case 'chat.send':{if(p.prompt==='BUSY_FIXTURE'){fail('conversation already running: run-fixture',-32009);break}if(p.prompt==='FAIL_FIXTURE')throw Error('fixture: 模型连接失败');const runId=`run-${sequence++}`,cid=p.conversationId;const run={id:runId,status:'running'};runs.set(cid,run);reply({accepted:true,conversationId:cid,runId,status:'running'});note(cid,runId,{type:'user',text:p.prompt});note(cid,runId,{type:'started'});note(cid,runId,{type:'tool',name:'Read'});if(p.prompt==='HANG_FIXTURE'){note(cid,runId,{type:'text',delta:'停止测试夹具正在运行。'});break}setTimeout(()=>note(cid,runId,{type:'text',delta:'已读取本地夹具。\n\n'}),120);setTimeout(()=>{note(cid,runId,{type:'text',delta:'**验证通过**，等待人工检查。'});run.status='completed';note(cid,runId,{type:'completed'});conversations.find(c=>c.id===cid).updated_at=Date.now()},250);break}
    case 'tasks.list':reply(tasks.map(({id,title,status,agent,parent_id,created_at,updated_at})=>({id,title,status,agent,parent_id,created_at,updated_at})));break
    case 'tasks.conversations':if(p.taskId&&!tasks.some(t=>t.id===p.taskId))throw Error('task not found');reply({links:taskConversationLinks.filter(link=>!p.taskId||link.taskId===p.taskId)});break
    case 'tasks.get':if(!task())throw Error('task not found');reply(task());break
    case 'tasks.create':{if(!p.agent||!agents.some(a=>a.id===p.agent&&a.installed&&a.capabilities?.conversationAdapter))throw Error('agent is not chat capable');const t=makeTask(p.title);t.agent=p.agent;tasks.push(t);reply(t);break}
    case 'tasks.update':{const t=task();if(t.status!=='pending')throw Error('Only pending tasks are editable');Object.assign(t,{title:p.title,description:p.description,agent:p.agent,project_id:p.projectId,dependencies:p.dependencies,updated_at:Date.now()});reply(t);break}
    case 'tasks.submitPlan':case 'tasks.approve':case 'tasks.run':case 'tasks.accept':case 'tasks.rework':case 'tasks.reject':case 'tasks.cancel':{
      const t=task();if(!t)throw Error('task not found')
      const rules={'tasks.submitPlan':['pending','awaiting_approval'],'tasks.approve':['awaiting_approval','ready'],'tasks.run':['ready','running'],'tasks.accept':['review','done'],'tasks.reject':['awaiting_approval','rejected']}
      if(['tasks.rework','tasks.reject','tasks.cancel'].includes(method)&&!p.reason?.trim())throw Error('reason required / 请填写原因')
      if(rules[method]&&t.status!==rules[method][0])throw Error(`illegal operation in ${t.status}`)
      if(method==='tasks.submitPlan'){if(!p.plan?.trim())throw Error('plan required');t.plan=p.plan}
      let next=rules[method]?.[1]
      if(method==='tasks.rework'){if(!['failed','rejected','review'].includes(t.status))throw Error('cannot rework');t.plan=null;next='pending'}
      if(method==='tasks.cancel')next='cancelled'
      if(method==='tasks.run'&&t.dependencies.some(id=>tasks.find(x=>x.id===id)?.status!=='done'))throw Error('dependencies not accepted')
      transition(t,next,p.reason||p.note);reply(t)
      if(method==='tasks.run')setTimeout(()=>transition(t,'review','本地夹具结果已就绪，待人工验收'),500)
      break
    }
    case 'projects.list':reply(projects);break
    case 'workspace.capabilities':reply({roots:[{id:'root-1',path:'/fixture/workspaces'}],commandsEnabled:false,fileLimit:2097152,pty:false,gitWrite:false,sandbox:false});break
    case 'files.list':reply(p.path==='src'?[{name:'main.rs',path:'src/main.rs',kind:'file',size:40}]:[{name:'src',path:'src',kind:'directory',size:0},{name:'README.md',path:'README.md',kind:'file',size:100}]);break
    case 'files.read':reply({path:p.path,text:files.get(p.path)||'',revision:'sha256:fixture-readonly'});break
    case 'git.diff':reply({text:'diff --git a/src/main.rs b/src/main.rs\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-fn main() {}\n+fn main() { println!("fixture"); }'});break
    case 'git.status':reply({text:' M src/main.rs'});break
    case 'git.log':reply({text:'abc123 fixture: initial commit'});break
    case 'ports.list':reply({ports:[{protocol:'tcp',address:'127.0.0.1',port:18598}]});break
    case 'skills.list':
      if(process.env.AGKER_TEST_SKILLS_UNAVAILABLE==='1')throw Error('fixture skill catalog unavailable')
      reply({skills,mcp:{configured:false,runtime:false,status:'not connected'}});break
    case 'skills.save':{
      const skill=p.skill
      if(!skill?.id?.trim()||!skill.name?.trim())throw Error('skill id and name required')
      if(Buffer.byteLength(skill.name.trim())>128||Buffer.byteLength(skill.description||'')>4096)throw Error('skill metadata exceeds byte limit')
      if(!Array.isArray(skill.agents)||skill.agents.some(id=>!agents.some(agent=>agent.id===id)))throw Error('unknown agent association')
      if(new Set(skill.agents).size!==skill.agents.length)throw Error('duplicate agent association')
      if(skills.some(item=>item.id!==skill.id&&item.name.toLowerCase()===skill.name.trim().toLowerCase()))throw Error('skill name already exists')
      const item={id:skill.id,name:skill.name.trim(),description:skill.description||'',agents:[...skill.agents]}
      const index=skills.findIndex(item=>item.id===skill.id)
      if(index<0)skills.push(item);else skills[index]=item
      reply(item);break
    }
    case 'skills.delete':{
      const index=skills.findIndex(item=>item.id===p.id)
      if(index<0)throw Error('skill not found')
      skills.splice(index,1);reply({ok:true});break
    }
    case 'commands.list':case 'squads.list':reply([]);break
    case 'provider.list':reply(providers);break
    case 'provider.routingStatus':reply({environmentPinned:false});break
    case 'provider.save':{
      const index=providers.findIndex(x=>x.id===p.id), previous=providers[index]
      if(p.id&&!previous)throw Error('provider not found')
      if(!p.name?.trim()||!p.baseUrl?.trim())throw Error('name and baseUrl required')
      if(!['openai_chat','openai_responses','anthropic'].includes(p.upstreamKind))throw Error('unsupported upstream kind')
      const item={id:previous?.id||`provider-${sequence++}`,name:p.name.trim(),baseUrl:p.baseUrl,upstreamKind:p.upstreamKind,hasKey:previous?.hasKey||Boolean(p.apiKey),enabled:p.enabled}
      if(previous)providers[index]=item;else providers.push(item)
      reply(item);break
    }
    case 'provider.delete':{
      if(agentModels.some(x=>x.providerId===p.id))throw Error('provider is assigned to an agent; clear route first')
      const index=providers.findIndex(x=>x.id===p.id);if(index<0)throw Error('provider not found')
      providers.splice(index,1);reply({ok:true});break
    }
    case 'provider.models':{
      const item=providers.find(x=>x.id===p.id);if(!item)throw Error('provider not found')
      if(!item.enabled)throw Error('provider is disabled')
      if(item.baseUrl.includes('no-catalog'))throw Error('model discovery unavailable; enter model ID manually')
      reply([{id:'fixture-model-a',name:'Fixture Model A'},{id:'fixture-model-b',name:'Fixture Model B'}]);break
    }
    case 'agentModels.get':reply(agentModels);break
    case 'agentModels.set':{
      if(!['claude','codex'].includes(p.agent))throw Error('third-party provider adapter unavailable')
      const index=agentModels.findIndex(x=>x.agent===p.agent)
      if(p.providerId===''){if(index>=0)agentModels.splice(index,1);reply({agent:p.agent,providerId:'',modelId:''});break}
      const item=providers.find(x=>x.id===p.providerId);if(!item?.enabled)throw Error('provider unavailable')
      if(!p.modelId?.trim())throw Error('model ID required')
      const route={agent:p.agent,providerId:p.providerId,modelId:p.modelId.trim()}
      if(index>=0)agentModels[index]=route;else agentModels.push(route)
      reply(route);break
    }
    case 'provider.get':reply(provider);break
    case 'provider.set':provider={...provider,baseUrl:p.baseUrl,upstreamKind:p.kind,hasKey:provider.hasKey||Boolean(p.apiKey),enabled:p.enabled};reply({ok:true,proxy:provider.proxy});break
    default:fail('fixture method not supported: '+method)
  }}catch(error){fail(error.message,error.code)}
}))
server.listen(port,'127.0.0.1',()=>console.log(`Mock UI fixture listening on http://127.0.0.1:${port}/`))
for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>{for(const s of wss.clients)s.terminate();server.close(()=>process.exit())})
