import { renderMessage, messageActions, conversationMarkdown } from './message-view.js?v=20261213r2'
import { createWorkspace } from './workspace-view.js?v=20261213r2'
import { createTaskBoard } from './task-view.js?v=20261215b3'
import { createConversationFeed } from './conversation-feed.js?v=20261213r2'
import { createConversationList } from './lib/conversation-list.js?v=20261213r2'
import { createAppearance } from './lib/appearance.js?v=20261214v3'
import { createModelManager } from './lib/model-manager.js?v=20261213r2'
import { initPanelResize } from './lib/panel-resize.js?v=20261213r2'
import { createCollaborationView } from './lib/collaboration-view.js?v=20261215b3'
import { createMobileShell } from './lib/mobile.js?v=20261213mobile1'
import { createReadinessPanel, evaluateReadiness } from './lib/readiness.js?v=20261214v4'
import { createSettingsHub } from './lib/settings-hub.js?v=20261215b3'

const state = { ws: null, token: null, cid: null, tab: 'chats', conversations: [], activeConversation: null, agents: [], installing: new Map(), requestId: 0, requests: new Map(), reconnectTimer: null, reconnectDelay: 800, readiness: null, readinessData: null, readinessErrors: {}, creatingConversation: false }
let modelManager = null
const $ = (id) => document.getElementById(id)
const taskBoard = createTaskBoard($('board'), rpc, notify, (id,title,agent) => { show('chats'); void openConversation(id,title,agent) }, {onConversationsChanged:refreshConversations,currentConversationId:()=>state.cid,beforeCreateConversation:ensureConversationReady})
function setBusy(busy) {
  state.turn = Boolean(busy)
  $('prompt').readOnly = state.turn
  $('send').disabled = state.turn || $('prompt').disabled
  $('stop').hidden = !state.turn
  if (!state.turn) $('stop').disabled = false
  $('conversation-project').disabled = state.turn
}
const conversationFeed = createConversationFeed({rpc, addMessage, renderMessage, currentId:()=>state.cid, onBusy:setBusy, notify})
const SECTIONS = {
  chats: ['会话', '任务与对话', '按任务追踪讨论与历次执行；普通对话单独保留。'],
  tasks: ['任务', '执行看板', '跟踪待办、运行中的工作与待验收结果。'],
  team: ['团队', '交接工作流', '定义每一步职责，传递前序结果，追踪执行并由人工验收。'],
  agents: ['智能体', '本机 Agent', '管理安装在这台 NAS 上的命令行 Agent。'],
  models: ['模型', '模型路由', '为支持的 Agent 配置上游服务商。'],
  workspace: ['工作区', '项目与文件', '文件预览、编辑与只读 Git。'],
  settings: ['设置', '集中设置', '通用、模型、Agent、团队、技能与 MCP、权限、工作区、外观与关于；未实现项如实标注。'],
}

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    if (state.ws?.readyState !== WebSocket.OPEN) {
      reject(new Error('连接已断开，正在重连'))
      return
    }
    if (/^(settings|workspace|projects|files|git|ports|commands|conversations|messages|tasks|squads|skills|agents|agentModels|provider|chat)\./.test(method)) {
      if (!state.token) { reject(new Error('工作区授权未就绪，请刷新页面重试')); return }
      params = {...params, token: state.token}
    }
    const id = ++state.requestId
    const timer = setTimeout(() => {
      state.requests.delete(id)
      reject(new Error('等待服务响应超时，请先查看执行结果'))
    }, ['agents.install','squads.send'].includes(method) ? 660000 : 30000)
    state.requests.set(id, {resolve, reject, timer})
    try { state.ws.send(JSON.stringify({jsonrpc: '2.0', id, method, params})) }
    catch (error) {
      clearTimeout(timer)
      state.requests.delete(id)
      reject(error)
    }
  })
}

const workspaceView = createWorkspace($('view-workspace'), rpc)
const settingsHub = createSettingsHub({
  root: $('view-settings'),
  navigate: tab => show(tab),
  getSnapshot: () => state.readinessData ? {data: state.readinessData, readiness: state.readiness} : null,
  rpc,
})
const appearance = createAppearance(settingsHub.appearanceRoot, rpc, notify, {heading: false})
const chatReadiness = createReadinessPanel($('chat-readiness'), {onAction: action => { if (action?.tab) show(action.tab) }})
const collaborationView = createCollaborationView({root:$('view-team'),rpc,notify,onOpenConversation:(id,title,agent)=>{show('chats');void openConversation(id,title,agent)}})
const mobileShell = createMobileShell({notify})
mobileShell.init()
const conversationList = createConversationList({root:$('conversations'),search:$('conversation-search'),rpc,currentId:()=>state.cid,
  open:(...args)=>{show('chats');void openConversation(...args)}, openTask:id=>{show('tasks');void taskBoard.open(id)}, notify,
  changed:c=>{if(c?.id===state.cid){state.activeConversation={...state.activeConversation,...c};$('title').textContent=c.title}},
  removed:id=>{if(state.cid!==id)return;conversationFeed.clear();state.cid=null;state.activeConversation=null;try{localStorage.removeItem('agker.activeConversation')}catch{};$('messages').querySelectorAll('.msg').forEach(n=>n.remove());$('welcome-state').hidden=false;$('title').textContent='选择一段会话';$('prompt').value='';$('prompt').disabled=true;$('send').disabled=true;$('export-conversation').disabled=true}
})
async function loadModelManager() {
  const root = $('model-manager')
  if (!root) return
  if (!modelManager) modelManager = createModelManager({
    root,
    rpc,
    notify,
    loadAgents: async () => {
      const list = await rpc('agents.list', {})
      state.agents = list
      return list
    },
  })
  await modelManager.load()
}

function contextLinks(tab) {
  const links = tab === 'tasks' ? [['待规划','[data-status="pending"]'],['待批准','[data-status="awaiting_approval"]'],['可执行','[data-status="ready"]'],['执行中','[data-status="running"]'],['待验收','[data-status="review"]'],['已验收','[data-status="done"]']] : ({team:[['团队配置','#new-squad'],['协作记录','.team-session']],agents:[['安装与版本','#agent-manager']],models:[['服务商','#model-manager'],['Agent 路由','#mm-routes']],workspace:[['项目与文件','.ws-project-bar'],['工作区面板','.ws-tabs']],settings:[['通用','#settings-general'],['模型','#settings-models'],['外观与关于','#settings-appearance']]})[tab] || []
  $('section-links').replaceChildren(...links.map(([name,selector])=>{const b=document.createElement('button');b.type='button';b.textContent=name;b.onclick=()=>{if(tab==='settings'&&selector.startsWith('#settings-'))settingsHub.open(selector.slice('#settings-'.length));else{const target=$(`view-${tab}`).querySelector(selector);target?.scrollIntoView({block:'nearest'})}document.body.dataset.contextOpen='false';$('toggle-context').setAttribute('aria-expanded','false')};return b}))
}

function show(tab) {
  if (!SECTIONS[tab]) return
  notify('')
  state.tab = tab
  for (const name of Object.keys(SECTIONS)) {
    const button = $(`tab-${name}`)
    const active = name === tab
    button.classList.toggle('is-active', active)
    if (active) button.setAttribute('aria-current', 'page')
    else button.removeAttribute('aria-current')
    $(`view-${name}`).hidden = !active
  }
  $('topbar-title').textContent = SECTIONS[tab][0]
  $('section-title').textContent = SECTIONS[tab][1]
  $('section-description').textContent = SECTIONS[tab][2]
  $('chat-context').hidden = tab !== 'chats'
  $('section-context').hidden = tab === 'chats'
  if (tab === 'tasks') void renderTasks()
  collaborationView.setVisible(tab === 'team')
  if (tab === 'agents') void renderAgentManager()
  if (tab === 'models') void loadModelManager()
  if (tab === 'workspace') void workspaceView.refresh()
  if (tab === 'settings' && state.token) {
    if (!settingsHub.openFromHash(location.hash)) settingsHub.open('general')
    void appearance.load()
    void refreshReadiness()
  }
  if (tab === 'chats' && state.token) void refreshReadiness()
  contextLinks(tab)
  $('toggle-context').textContent = tab === 'chats' ? '会话列表' : '页面导航'
  document.body.dataset.contextOpen = 'false'
  $('toggle-context').setAttribute('aria-expanded','false')
  document.body.dataset.view = tab
}

function notify(message, error = true) {
  const notice = $('notice')
  notice.textContent = message
  notice.dataset.error = String(error)
  notice.hidden = !message
}

async function refreshConversations() { await conversationList.refresh() }
function renderConversations(list) { state.conversations = list; conversationList.set(list) }

function addMessage(role, text) {
  const feed = $('messages'), follow = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 96
  $('welcome-state').hidden = true
  const div = document.createElement('article')
  div.className = 'msg'
  div.dataset.role = role
  const speaker = document.createElement('div')
  speaker.className = 'message-speaker'
  speaker.textContent = role === 'user' ? '你' : 'Agent'
  const body = document.createElement('div')
  body.className = 'message-body'
  renderMessage(body, text, role !== 'user')
  div.append(speaker, body, messageActions(body, text))
  $('messages').append(div)
  if (follow) feed.scrollTop = feed.scrollHeight
  return body
}

function supportsConversation(agent) { return agent.capabilities?.conversationAdapter === true }

function agentLabel(agent) {
  return ({claude:'Claude Code',codex:'Codex',opencode:'OpenCode',gemini:'Gemini',kimi:'Kimi',codebuddy:'CodeBuddy',dsh:'DeepSeek Harness',pi:'Pi',mcode:'MiniMax Code',zcode:'ZCode'})[agent] || agent || 'Agent'
}

async function openConversation(id, title, agent) {
  conversationFeed.saveDraft(state.cid, $('prompt').value)
  state.cid = id
  try { localStorage.setItem('agker.activeConversation', id); localStorage.setItem(`agker.read.${id}`,String(Date.now())) } catch {}
  $('title').textContent = title || '新会话'
  $('active-agent').textContent = agentLabel(agent || 'claude')
  state.activeConversation = {id, title: title || '新会话', agent: agent || 'claude'}
  $('export-conversation').disabled = false
  $('prompt').value = conversationFeed.readDraft(id)
  $('welcome-state').hidden = true
  $('prompt').disabled = true
  $('send').disabled = true
  try { await conversationFeed.load(id) }
  catch { return }
  if (state.cid !== id) return
  $('prompt').disabled = false
  $('send').disabled = Boolean(state.turn) || $('prompt').disabled
  $('stop').hidden = !state.turn
  void bindConversationProject(id)
  void refreshConversations()
}

async function renderTasks() { await taskBoard.refresh() }

let readinessRequest = null
async function refreshReadiness() {
  if (!state.token) return
  if (readinessRequest) return readinessRequest
  const token = state.token
  readinessRequest = (async () => {
    const definitions = [
      ['agents', 'agents.list'],
      ['providers', 'provider.list'],
      ['routing', 'provider.routingStatus'],
      ['routes', 'agentModels.get'],
      ['projects', 'projects.list'],
      ['workspace', 'workspace.capabilities'],
    ]
    const settled = await Promise.allSettled(definitions.map(([, method]) => rpc(method, {})))
    const data = {}, errors = {}
    definitions.forEach(([key], index) => {
      const result = settled[index]
      if (result.status === 'fulfilled') data[key] = result.value
      else errors[key] = result.reason?.message || String(result.reason || '读取失败')
    })
    if (state.token !== token) return
    state.readinessData = {...data, routingStatus: data.routing}
    state.readinessErrors = errors
    applyReadiness()
  })().finally(() => { readinessRequest = null })
  return readinessRequest
}

function applyReadiness() {
  if (!state.readinessData) return
  const picker = $('conversation-agent')
  const previous = picker.value
  const readiness = evaluateReadiness({...state.readinessData, errors: state.readinessErrors, selectedAgent: previous})
  state.readiness = readiness
  settingsHub.update({data: state.readinessData, errors: state.readinessErrors, readiness})
  const usable = readiness.usableAgents || []
  picker.replaceChildren(...usable.map(id => new Option(agentLabel(id), id)))
  if (usable.length) {
    picker.disabled = false
    picker.title = '已安装且有对话驱动；账号登录态由 Agent 自己维护'
    picker.value = usable.includes(previous) ? previous : usable[0]
  } else {
    picker.add(new Option('没有可用的 Agent', ''))
    picker.disabled = true
    picker.title = '请先在“智能体”页安装具备对话驱动的 Agent'
  }
  const agents = Array.isArray(state.readinessData?.agents) ? state.readinessData.agents : []
  $('npm-hint').hidden = !agents.length || agents[0].installable !== false
  const canStart = Boolean(state.token) && readiness.canStartChat === true && !state.creatingConversation
  $('new').disabled = !canStart
  $('welcome-new').disabled = !canStart
  chatReadiness.render(readiness)
}

async function ensureConversationReady(agent) {
  await refreshReadiness()
  if (!state.token || !state.readinessData) throw new Error('连接未就绪，请重新读取首启检查')
  const readiness = evaluateReadiness({...state.readinessData, errors: state.readinessErrors, selectedAgent: agent})
  state.readiness = readiness
  applyReadiness()
  if (!readiness.canStartChat) {
    chatReadiness.render(readiness)
    throw new Error('没有可用的对话智能体或已知可用的模型路由，请先处理首启检查')
  }
  if (!readiness.usableAgents.includes(agent)) throw new Error('该 Agent 未安装或没有对话驱动')
  return true
}

async function renderAgentManager() {
  let list
  try {
    list = await rpc('agents.list', {})
  } catch (error) {
    $('agent-manager').textContent = `加载失败：${error.message}`
    return
  }
  state.agents = list
  $('npm-hint').hidden = !list.length || list[0].installable !== false
  const supported = list.filter(supportsConversation)
  const ready = supported.filter(agent => agent.installed)
  const summary = $('agent-conversation-summary')
  if (summary) summary.textContent = `已安装且有对话驱动：${ready.length} 个；已实现对话驱动：${supported.length} 个。安装适配只负责安装工具；缺少对话驱动的 Agent 暂不出现在新会话选择器中。对话驱动不代表账号已登录或真实模型已验收。`
  const box = $('agent-manager')
  box.innerHTML = ''
  for (const agent of list) {
    const row = document.createElement('div')
    row.className = 'agent-row'
    row.dataset.id = agent.id
    const head = document.createElement('div')
    const name = document.createElement('span')
    name.className = 'id'
    name.textContent = agent.id
    const stateEl = document.createElement('span')
    stateEl.className = 'state'
    head.className = 'agent-cell-name'
    head.append(name)
    const stateCell = document.createElement('div')
    stateCell.className = 'agent-cell-state'
    stateCell.append(stateEl)
    const actions = document.createElement('div')
    actions.className = 'actions'
    const log = document.createElement('div')
    log.className = 'log'
    row.append(head, stateCell, actions, log)
    box.append(row)

    const live = state.installing.get(agent.id)
    if (live) {
      if (live.phase === 'failed') {
        stateEl.textContent = `安装失败：${live.error}`
        stateEl.dataset.bad = '1'
      } else if (live.phase === 'node') {
        stateEl.textContent = '准备运行环境…'
        stateEl.dataset.busy = '1'
      } else {
        stateEl.textContent = '安装中…'
        stateEl.dataset.busy = '1'
      }
      log.textContent = live.line || ''
    } else if (agent.installed) {
      stateEl.textContent = `已安装${agent.version ? ' · ' + agent.version : ''}`
      stateEl.dataset.ok = '1'
    } else if (agent.installable === false) {
      stateEl.textContent = '未安装 · 未检测到 Node（已禁用下载）'
    } else if (agent.nodeReady === false) {
      stateEl.textContent = '未安装 · 首次安装会下载 Node（约 50MB）'
    } else {
      stateEl.textContent = '未安装'
    }
    const capabilities = document.createElement('div')
    capabilities.className = 'agent-capabilities'
    for (const [key, label] of [['installAdapter','安装适配'],['detectionAdapter','检测适配'],['conversationAdapter','对话适配'],['thirdPartyProviderAdapter','第三方模型适配'],['toolApprovalAdapter','执行前审批']]) {
      const badge = document.createElement('span')
      const supported = agent.capabilities?.[key]
      badge.dataset.supported = String(supported === true)
      badge.textContent = `${label}：${supported === true ? '有' : supported === false ? '无' : '未知'}`
      capabilities.append(badge)
    }
    capabilities.title = `适配存在不代表已登录或真机可用；协议：${agent.capabilities?.protocol || '未知'}`
    stateCell.append(capabilities)
    const explanation = document.createElement('p')
    explanation.className = 'field-caption'
    explanation.textContent = supportsConversation(agent)
      ? agent.installed ? '已提供对话驱动，可在新会话中选择；账号登录与运行时协议能力仍需验证。' : '已提供对话驱动，安装后可在新会话中选择；安装不会自动登录账号。'
      : '仅提供安装与检测，对话协议尚未适配；不能从工作台发送消息。'
    if (!supportsConversation(agent) && agent.chatUnavailableReason) explanation.title = agent.chatUnavailableReason
    stateCell.append(explanation)

    if (agent.installed && !live) {
      const button = document.createElement('button')
      button.className = 'ghost'
      button.textContent = '卸载'
      button.onclick = async () => {
        if (!window.confirm(`卸载 ${agent.id}？`)) return
        button.disabled = true
        try {
          const result = await rpc('agents.uninstall', { id: agent.id })
          if (!result.ok) window.alert(`卸载失败：${result.busy ? '安装进行中' : result.error || '未知错误'}`)
        } catch (error) {
          window.alert(`卸载失败：${error.message}`)
        } finally {
          void renderAgentManager()
        }
      }
      actions.append(button)
    } else if (!agent.installed) {
      const button = document.createElement('button')
      button.textContent = '安装'
      // A missing Node is no longer a blocker: the backend downloads one.
      button.disabled = (live && live.phase !== 'failed') || agent.installable === false
      if (agent.installable === false) button.title = '未检测到 Node，且已禁用下载（AGKER_NODE_DOWNLOAD=0）'
      else if (agent.nodeReady === false) button.title = '首次安装会下载 Node（约 50MB）'
      button.onclick = async () => {
        button.disabled = true
        state.installing.set(agent.id, { phase: 'node', line: '准备运行环境…' })
        try {
          const result = await rpc('agents.install', { id: agent.id })
          if (!result.started) {
            state.installing.delete(agent.id)
            if (result.busy) window.alert(`${agent.id} 正在安装中`)
            else if (result.error) window.alert(result.error)
          }
        } catch (error) {
          state.installing.delete(agent.id)
          window.alert(`安装失败：${error.message}`)
        }
        void renderAgentManager()
      }
      actions.append(button)
    }
  }
}

function updateAgentLive(id) {
  const row = document.querySelector(`.agent-row[data-id="${CSS.escape(id)}"]`)
  const live = state.installing.get(id)
  if (!row || !live) return
  const stateEl = row.querySelector('.state')
  stateEl.textContent = live.phase === 'node' ? '准备运行环境…' : '安装中…'
  stateEl.dataset.busy = '1'
  delete stateEl.dataset.ok
  delete stateEl.dataset.bad
  row.querySelectorAll('button').forEach((button) => { button.disabled = true })
  if (live.line) {
    const log = row.querySelector('.log')
    log.textContent += (log.textContent ? '\n' : '') + live.line
    log.scrollTop = log.scrollHeight
  }
}

function agentEvent(params) {
  const id = params.id
  if (params.phase === 'node') {
    state.installing.set(id, { phase: 'node', line: params.line || '准备运行环境…' })
    if (state.tab === 'agents') updateAgentLive(id)
    return
  }
  if (params.phase === 'install') {
    state.installing.set(id, { phase: 'install', line: params.line || '' })
    if (state.tab === 'agents') updateAgentLive(id)
    return
  }
  if (params.phase === 'failed') {
    state.installing.set(id, { phase: 'failed', error: params.error || params.line || '安装失败', line: params.line || '' })
  } else if (params.phase === 'done') {
    state.installing.delete(id)
  }
  if (state.tab === 'agents') void renderAgentManager()
  if (params.phase === 'done') void refreshReadiness()
}

function connect() {
  if (state.ws && [WebSocket.OPEN, WebSocket.CONNECTING].includes(state.ws.readyState)) return
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws'
  const ws = new WebSocket(`${scheme}://${location.host}/rpc`)
  state.ws = ws
  ws.onopen = async () => {
    if (state.ws !== ws) return
    state.reconnectDelay = 800
    $('health').dataset.state = 'connected'
    $('health').querySelector('span').textContent = '已连接'
    try {
      const response = await fetch('/session', {cache: 'no-store'})
      if (!response.ok) throw new Error('无法创建工作区授权会话')
      const session = await response.json()
      if (state.ws !== ws || ws.readyState !== WebSocket.OPEN) return
      state.token = session.token
      void refreshReadiness()
      void refreshTaskAgentOptions()
      void appearance.load()
      renderConversations(await rpc('conversations.list', {}))
      void refreshConversations()
      if (state.cid) {
        await conversationFeed.load(state.cid, {reconnect:true})
        $('prompt').disabled = false
        $('send').disabled = Boolean(state.turn) || $('prompt').disabled
        $('stop').hidden = !state.turn
        void bindConversationProject(state.cid)
      } else {
        let saved; try { saved = localStorage.getItem('agker.activeConversation') } catch {}
        const previous = state.conversations.find(c=>c.id===saved)
        if(previous)await openConversation(previous.id,previous.title,previous.agent)
      }
      if (state.tab === 'tasks') void renderTasks()
      collaborationView.connectionChanged(true)
      if (state.tab === 'agents') void renderAgentManager()
      if (state.tab === 'models') void loadModelManager()
      openHashDestination()
    } catch (error) { console.error('Agker reconnect:', error) }
  }
  ws.onclose = () => {
    if (state.ws !== ws) return
    state.token = null
    conversationFeed.disconnected()
    collaborationView.connectionChanged(false)
    $('send').disabled = true
    $('new').disabled = true
    $('welcome-new').disabled = true
    for (const request of state.requests.values()) {
      clearTimeout(request.timer)
      request.reject(new Error('连接已断开，请检查执行结果后重试'))
    }
    state.requests.clear()
    $('health').dataset.state = 'disconnected'
    $('health').querySelector('span').textContent = '正在重连'
    if (state.reconnectTimer) clearTimeout(state.reconnectTimer)
    state.reconnectTimer = setTimeout(connect, state.reconnectDelay)
    state.reconnectDelay = Math.min(state.reconnectDelay * 1.7, 8000)
  }
  ws.onerror = () => ws.close()
  ws.onmessage = (event) => {
    let msg
    try { msg = JSON.parse(event.data) } catch { return }
    const request = state.requests.get(msg.id)
    if (request) {
      clearTimeout(request.timer)
      state.requests.delete(msg.id)
      if (msg.error) {
        const failure = new Error(msg.error.message)
        failure.code = msg.error.code
        request.reject(failure)
      } else request.resolve(msg.result)
      return
    }
    if (msg.method === 'agent.event') { agentEvent(msg.params); return }
    if (msg.method !== 'chat.event') return
    if (msg.params.squadId) return // Legacy broadcast notifications are not persistent handoff runs.
    conversationFeed.event(msg.params)
    conversationList.update(msg.params)
    if (['completed','error'].includes(msg.params.event?.type) && state.tab === 'tasks') void renderTasks()
  }
}

$('tab-settings').onclick = () => show('settings')
$('toggle-context').onclick = () => {const open=document.body.dataset.contextOpen!=='true';document.body.dataset.contextOpen=String(open);$('toggle-context').setAttribute('aria-expanded',String(open))}
document.addEventListener('keydown',event=>{if(event.defaultPrevented||event.target.closest?.('dialog[open],.conversation-menu'))return;if(event.key==='Escape'&&document.body.dataset.contextOpen==='true'){document.body.dataset.contextOpen='false';$('toggle-context').setAttribute('aria-expanded','false');$('toggle-context').focus()}})
$('retry-conversation').onclick = () => { if(state.cid)void openConversation(state.cid,state.activeConversation?.title,state.activeConversation?.agent) }
$('export-conversation').onclick = async () => {
  if (!state.activeConversation) return
  const conversation = {...state.activeConversation}
  const button = $('export-conversation')
  button.disabled = true
  try {
    const messages = await rpc('messages.list', {conversationId: conversation.id})
    const url = URL.createObjectURL(new Blob([conversationMarkdown(conversation, messages)], {type: 'text/markdown;charset=utf-8'}))
    const anchor = document.createElement('a')
    anchor.href = url
    anchor.download = `${conversation.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 100) || 'agker-conversation'}.md`
    document.body.append(anchor)
    anchor.click()
    anchor.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (error) { notify(`导出失败：${error.message}`) }
  finally { button.disabled = !state.cid }
}

$('tab-chats').onclick = () => show('chats')
$('tab-tasks').onclick = () => show('tasks')
$('tab-team').onclick = () => show('team')
$('tab-agents').onclick = () => show('agents')
$('tab-models').onclick = () => show('models')
$('tab-workspace').onclick = () => show('workspace')

async function createConversation() {
  const button = $('new')
  if (button.disabled || state.creatingConversation) return
  const choice = $('conversation-agent').value
  state.creatingConversation = true
  button.disabled = true
  $('welcome-new').disabled = true
  notify('')
  try {
    await ensureConversationReady(choice)
    const c = await rpc('conversations.create', {title: `${agentLabel(choice)} 会话`, agent: choice})
    show('chats')
    await openConversation(c.id, c.title, c.agent)
    $('prompt').focus()
  } catch (error) { notify(`新建会话失败：${error.message}`) }
  finally {
    state.creatingConversation = false
    applyReadiness()
  }
}

$('new').onclick = createConversation
$('welcome-new').onclick = createConversation
async function refreshTaskAgentOptions() {
  const select = $('task-create-agent')
  if (!select) return
  try {
    const agents = await rpc('agents.list', {})
    const available = agents.filter(agent => agent.installed && agent.capabilities?.conversationAdapter)
    const previous = select.value
    select.replaceChildren(...available.map(agent => new Option(agent.id + (agent.installed ? '' : '（未安装）'), agent.id)))
    if (available.some(agent => agent.id === previous)) select.value = previous
    select.disabled = !available.length
    select.title = available.length ? '选择任务执行 Agent' : '没有已适配的对话 Agent'
  } catch (error) { notify(`读取任务 Agent 失败：${error.message}`) }
}
$('new-task').onsubmit = async (event) => {
  event.preventDefault()
  const title = $('task-title').value.trim()
  const agent = $('task-create-agent').value
  if (!title || !agent) return
  try {
    await rpc('tasks.create', { title, agent })
    $('task-title').value = ''
    void renderTasks()
  } catch (error) { notify(`创建任务失败：${error.message}`) }
}
$('stop').addEventListener('click', () => { void conversationFeed.stop() })
$('prompt').onkeydown = (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return
  event.preventDefault()
  $('compose').requestSubmit()
}

$('compose').onsubmit = async (event) => {
  event.preventDefault()
  const prompt = $('prompt').value.trim()
  if (!prompt || !state.cid || state.turn || $('prompt').disabled) return
  const cid = state.cid
  setBusy(true)
  try {
    let pending
    try { pending = JSON.parse(localStorage.getItem(`agker.pending.${cid}`) || 'null') } catch {}
    if (!pending || pending.prompt !== prompt) pending = {prompt, requestId: crypto.randomUUID ? crypto.randomUUID() : `request-${Date.now()}-${Math.random()}`}
    try { localStorage.setItem(`agker.pending.${cid}`, JSON.stringify(pending)) } catch {}
    const result = await rpc('chat.send', {conversationId: cid, ...pending})
    try { localStorage.removeItem(`agker.pending.${cid}`) } catch {}
    if (cid === state.cid) {
      $('prompt').value = ''
      conversationFeed.saveDraft(cid, '')
      conversationFeed.accepted(result)
      // Canonical replay also handles a very short run completing before its acceptance reply.
      await conversationFeed.load(cid, {reconnect:true})
    }
  } catch (error) {
    if (error.code === -32009) notify("这个会话还在运行：等这一轮结束，或点停止后再发")
    else notify(`发送未确认：${error.message}。草稿已保留，请检查运行记录后再试。`)
    if(cid === state.cid) {
      setBusy(false)
      if(state.ws?.readyState === WebSocket.OPEN)void conversationFeed.load(cid,{reconnect:true}).catch(()=>{})
    }
  }
}

async function loadProjectOptions() {
  try {
    const projects = await rpc('projects.list', {})
    const select = $('conversation-project')
    select.replaceChildren(new Option('本项目外', ''))
    for (const project of projects) select.add(new Option(project.name, project.id))
    return projects
  } catch { return [] }
}

async function bindConversationProject(id) {
  const select = $('conversation-project')
  select.disabled = true
  const projects = await loadProjectOptions()
  if (state.cid !== id) return
  try {
    const binding = await rpc('conversations.configuration', {conversationId: id})
    select.value = projects.some(project => project.id === binding.projectId) ? binding.projectId : ''
    select.disabled = Boolean(state.turn)
    select.title = binding.projectPath || '此会话未绑定项目；Agent 将在应用目录运行。'
  } catch (error) { notify(`读取会话项目失败：${error.message}`) }
}

$('conversation-project').onchange = async () => {
  if (!state.cid) return
  const select = $('conversation-project')
  select.disabled = true
  try {
    await rpc('conversations.setProject', {conversationId: state.cid, projectId: select.value || null})
    notify(select.value ? '会话已绑定项目' : '会话已解除项目绑定', false)
  } catch (error) { notify(`绑定失败：${error.message}`); await bindConversationProject(state.cid) }
  finally { select.disabled = false }
}

$('prompt').addEventListener('input', () => conversationFeed.saveDraft(state.cid, $('prompt').value))
$('conversation-agent').addEventListener('change', () => {
  if (!state.readinessData) return
  applyReadiness()
})
function openHashDestination() {
  if (!state.token || !location.hash) return false
  if (!/^#(settings(-|$)|appearance-heading$|about-heading$)/.test(location.hash)) return false
  show('settings')
  settingsHub.openFromHash(location.hash)
  return true
}
window.addEventListener('hashchange', () => { if (state.token) openHashDestination() })
initPanelResize()
setInterval(() => { if(state.tab === 'tasks' && !document.hidden && state.token)void renderTasks() }, 4000)
connect()
