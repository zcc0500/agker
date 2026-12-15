// Central settings skeleton. Sections that are not implemented say so; they
// never render a fake toggle. Existing pages remain the source of truth for
// model/agent/team/workspace operations, and old settings anchors redirect here.
import {createReadinessPanel, usableAgents, evaluateReadiness} from './readiness.js?v=20261214v4'

const SECTIONS = [
  ['general', '通用', '启动检查、作用域与默认行为'],
  ['models', '模型', '服务商、路由与生效时机'],
  ['agents', 'Agent', '安装、对话驱动与账号边界'],
  ['team', '团队', '顺序交接、验收与边界'],
  ['skills', '技能与 MCP', '扩展能力与真实状态'],
  ['permissions', '权限', '工具审批与执行边界'],
  ['workspace', '工作区', '项目目录与文件权限'],
  ['appearance', '外观与关于', '主题、文字、版本与来源'],
]
const ALIASES = {
  settings: 'general',
  'appearance-heading': 'appearance',
  'about-heading': 'appearance',
}
const VALID = new Set(SECTIONS.map(([id]) => id))

function sectionFromHash(hash) {
  const raw = String(hash || '').replace(/^#/, '')
  if (raw.startsWith('settings-')) {
    const id = raw.slice('settings-'.length)
    if (VALID.has(id)) return {section: id, anchor: null}
  }
  if (ALIASES[raw]) return {section: ALIASES[raw], anchor: raw}
  return null
}

const SECTION_HTML = {
  general: `<header class="settings-section-head"><span class="eyebrow">设置</span><h2 id="settings-general-heading">通用</h2>
    <p>先确认这座工作台现在能做什么。检查只读取现有状态，不会安装、登录或修改服务端配置。</p></header>
    <div id="settings-readiness"></div>
    <dl class="settings-facts"><div><dt>保存位置</dt><dd>本设备服务端数据目录；外观缓存只用于断网时先显示上次选择。</dd></div>
      <div><dt>保存失败</dt><dd>当前草稿保留在页面上，可重试保存；重新读取服务端会放弃草稿。</dd></div>
      <div><dt>凭据</dt><dd>服务商密钥只写服务端，前端不读取、不缓存、不写 localStorage。</dd></div></dl>`,
  models: `<header class="settings-section-head"><span class="eyebrow">连接</span><h2 id="settings-models-heading">模型</h2>
    <p>服务商与 Agent 路由仍在“模型”页管理；这里只汇总当前作用域和生效时机。</p></header>
    <p id="settings-model-status" class="settings-status" role="status">正在读取模型状态…</p>
    <ul class="settings-notes"><li>路由按 Agent 保存，下一次请求或 Agent 启动时生效；不会重写已经开始的运行。</li>
      <li>环境变量固定的上游优先于页面路由，页面不会假装可以覆盖。</li>
      <li>原生账号是否登录、额度是否可用，网关无法验证；这不会被写成“已就绪”。</li></ul>
    <button class="primary" type="button" data-go="models">打开模型与路由</button>`,
  agents: `<header class="settings-section-head"><span class="eyebrow">本机工具</span><h2 id="settings-agents-heading">Agent</h2>
    <p>安装、对话驱动、账号登录是三件不同的事。这里只汇总前两项。</p></header>
    <p id="settings-agent-status" class="settings-status" role="status">正在核对本机 Agent…</p>
    <ul class="settings-notes"><li>安装只代表命令行工具存在；没有对话驱动的 Agent 不会出现在新会话选择器。</li>
      <li>账号与模型登录态由各 Agent 自己维护，本页不代填、不保存凭据。</li></ul>
    <button class="primary" type="button" data-go="agents">管理 Agent</button>`,
  team: `<header class="settings-section-head"><span class="eyebrow">编排</span><h2 id="settings-team-heading">团队</h2>
    <p>当前只有顺序交接：每一步读取原始任务和有界前序结果，失败即停止，最后由人工验收。</p></header>
    <p class="settings-status" data-state="attention">团队配置是每个团队的局部设置，不集中在全局。尚不提供任意 DAG、并行执行、角色级工具权限或自动恢复。</p>
    <button class="primary" type="button" data-go="team">打开团队配置</button>`,
  skills: `<header class="settings-section-head"><span class="eyebrow">扩展</span><h2 id="settings-skills-heading">技能与 MCP</h2>
    <p>技能目录只保存元数据及可用 Agent 关联；不会向普通会话注入内容，也不会启动进程。</p></header>
    <form id="skills-form" class="settings-form"><label>名称<input id="skill-name" maxlength=128 required></label><label>说明<textarea id="skill-description" maxlength=4096 rows=3></textarea></label><fieldset><legend>显式关联 Agent</legend><div id="skill-agent-list"></div></fieldset><button class="primary" type="submit">保存技能</button><button id="skill-new" type="button">新建空白</button></form><p id="skills-status" class="settings-status" role="status">正在读取技能目录…</p><ul id="skills-list" class="settings-notes"></ul>
    <div class="settings-status" data-state="attention"><strong>MCP：配置与运行尚未接入。</strong>本地密钥存储、连接与工具调用均未实现；这里保存的技能不会启用 MCP。</div>`,
  permissions: `<header class="settings-section-head"><span class="eyebrow">安全边界</span><h2 id="settings-permissions-heading">权限</h2>
    <p>工具审批尚未实现：Claude、Codex、Gemini、OpenCode、Kimi 当前都没有已接线并验证可在工具执行前阻断的适配器。所有批准入口保持关闭，不向 Agent 授权。ACP permission 请求会收到 cancelled；当前回合失败并尝试终止，但不能保证不守协议的 Agent 在终止完成前没有执行工具。sessionId/toolCallId 尚未绑定到审批决策，因此不提供批准操作。</p></header>
    <ul class="settings-notes"><li>Agent 进程以应用 OS 用户执行，不是沙箱；会话绑定项目只改变运行目录，不等于限制文件访问。</li>
      <li>任务计划审批和团队最终验收都不替代工具批准；它们不能阻止 Agent 内部调用工具。</li>
      <li>本页说明不是执行权限控制，也不表示权限已保护或已验证；需要强隔离时，应在操作系统或容器层解决。</li></ul>
    <p class="settings-status" data-state="attention">工具审批入口继续关闭；技能引擎、团队状态机和 worktree 隔离仍未实现。</p>`,
  workspace: `<header class="settings-section-head"><span class="eyebrow">文件</span><h2 id="settings-workspace-heading">工作区</h2>
    <p>项目登记和会话绑定仍在“工作区”页；普通聊天不需要项目。</p></header>
    <p id="settings-workspace-status" class="settings-status" role="status">正在读取项目…</p>
    <button class="primary" type="button" data-go="workspace">打开工作区</button>`,
  appearance: `<header class="settings-section-head"><span class="eyebrow">本设备</span><h2 id="settings-appearance-heading">外观与关于</h2>
    <p>外观设置保存到此设备服务端，保存后立即生效；其他窗口重新读取后同步。</p></header>
    <div id="settings-appearance-mount"></div>`,
}

export function createSettingsHub({root, navigate = () => {}, getSnapshot = () => null, rpc = async () => {throw new Error('RPC unavailable')}} = {}) {
  if (!root) return {open: () => {}, refresh: () => {}, update: () => {}, openFromHash: () => false, appearanceRoot: null}
  root.innerHTML = `<div class="settings-layout"><nav class="settings-nav" aria-label="设置分组">
      ${SECTIONS.map(([id, label, hint], index) => `<button type="button" data-settings-nav="${id}"${index === 0 ? ' aria-current="page"' : ''}><span>${label}</span><small>${hint}</small></button>`).join('')}
    </nav><div class="settings-panel settings-body">
      ${SECTIONS.map(([id], index) => `<section class="settings-section" id="settings-${id}" data-settings-section="${id}" aria-labelledby="settings-${id}-heading"${index === 0 ? '' : ' hidden'}>${SECTION_HTML[id]}</section>`).join('')}
    </div></div>`
  const navButtons = [...root.querySelectorAll('[data-settings-nav]')]
  const sections = [...root.querySelectorAll('[data-settings-section]')]
  const readinessRoot = root.querySelector('#settings-readiness')
  const appearanceRoot = root.querySelector('#settings-appearance-mount')
  const skillId = () => globalThis.crypto?.randomUUID?.() || `skill-${Date.now()}-${Math.random().toString(16).slice(2)}`
  let editingSkill = ''
  async function loadSkills() {
    const status = root.querySelector('#skills-status'); if (!status) return
    try {
      const result = await rpc('skills.list', {})
      const skills = Array.isArray(result?.skills) ? result.skills : []
      const list = root.querySelector('#skills-list'); list.replaceChildren()
      for (const skill of skills) { const li = document.createElement('li'); const select = document.createElement('button'); select.type='button'; select.textContent=`${skill.name} · ${(skill.agents||[]).join(', ') || '未关联 Agent'}`; select.onclick=()=>{ editingSkill=skill.id; root.querySelector('#skill-name').value=skill.name; root.querySelector('#skill-description').value=skill.description||''; for(const c of root.querySelectorAll('[data-skill-agent]')) c.checked=(skill.agents||[]).includes(c.value) }; const del=document.createElement('button');del.type='button';del.textContent='删除';del.onclick=async()=>{try{await rpc('skills.delete',{id:skill.id});if(editingSkill===skill.id)resetSkill();await loadSkills()}catch(e){status.textContent=`删除失败：${e.message}`}};li.append(select,del);list.append(li) }
      status.textContent = skills.length ? `已保存 ${skills.length} 项技能配置（仅配置，不代表已启用）。` : '暂无技能；填写名称和说明，并显式选择可用 Agent。'
    } catch(error) { status.textContent=`读取失败：${error.message}` }
  }
  function resetSkill(){editingSkill='';root.querySelector('#skill-name').value='';root.querySelector('#skill-description').value='';for(const c of root.querySelectorAll('[data-skill-agent]'))c.checked=false}
  const readinessPanel = createReadinessPanel(readinessRoot, {
    mode: 'full',
    onAction: action => { if (action?.tab) navigate(action.tab) },
  })
  let current = 'general'
  let latest = null

  function setStatus(id, text, state = '') {
    const node = root.querySelector(`#${id}`)
    if (!node) return
    node.textContent = text
    if (state) node.dataset.state = state
    else delete node.dataset.state
  }

  function activate(id, {updateHash = true, anchor = null} = {}) {
    if (!VALID.has(id)) id = 'general'
    current = id
    if (id === 'skills') void loadSkills()
    for (const button of navButtons) {
      if (button.dataset.settingsNav === id) button.setAttribute('aria-current', 'page')
      else button.removeAttribute('aria-current')
    }
    for (const section of sections) section.hidden = section.dataset.settingsSection !== id
    if (updateHash) history.replaceState(null, '', `#settings-${id}`)
    requestAnimationFrame(() => {
      const target = anchor ? root.querySelector(`#${anchor}`) : root.querySelector(`#settings-${id}`)
      target?.scrollIntoView({block: 'start'})
      if (anchor) target?.focus?.({preventScroll: true})
    })
  }

  function open(id = 'general', options = {}) {
    activate(id, options)
  }

  function openFromHash(hash = location.hash) {
    const parsed = sectionFromHash(hash)
    if (!parsed) return false
    activate(parsed.section, {updateHash: false, anchor: parsed.anchor})
    return true
  }

  function update(next = {}, replace = false) {
    if (next) latest = replace ? next : {...latest, ...next, data: {...latest?.data, ...next.data}}
    const data = latest?.data
    const errors = latest?.errors || {}
    const readiness = latest?.readiness || (data ? evaluateReadiness({...data, errors}) : null)
    if (readiness) readinessPanel.render(readiness)
    if (!data) {
      setStatus('settings-model-status', '模型状态尚未读取。')
      setStatus('settings-agent-status', 'Agent 状态尚未读取。')
      setStatus('settings-workspace-status', '工作区状态尚未读取。')
      return
    }
    if (errors.agents) setStatus('settings-agent-status', `读取智能体失败：${errors.agents}；新建会话保持禁用。`, 'blocking')
    if (errors.projects || errors.workspace) setStatus('settings-workspace-status', `读取工作区失败：${errors.projects || errors.workspace}。普通聊天不需要项目，文件与 Git 可能暂不可用。`, 'attention')
    const modelCheck = readiness?.checks?.find(check => check.id === 'model')
    if (modelCheck) setStatus('settings-model-status',
      [modelCheck.summary, modelCheck.detail].filter(Boolean).join('。'), modelCheck.state)

    const agents = Array.isArray(data.agents) ? data.agents : []
    const installed = agents.filter(agent => agent?.installed).length
    const usable = usableAgents(agents)
    if (!errors.agents) setStatus('settings-agent-status',
      `已安装 ${installed} 个，具备对话驱动 ${usable.length} 个。安装不等于登录；账号就绪仍需各 Agent 自行验证。`,
      usable.length ? 'ok' : 'blocking')

    const projects = Array.isArray(data.projects) ? data.projects : []
    const roots = Array.isArray(data.workspace?.roots) ? data.workspace.roots.length : 0
    if (!errors.projects && !errors.workspace) setStatus('settings-workspace-status',
      `已登记 ${projects.length} 个项目，允许 ${roots} 个目录根。项目只影响绑定它的会话，普通聊天无需选择项目。`,
      'ok')
  }

  function refresh() {
    update(getSnapshot() || {}, true)
  }

  const skillAgents = root.querySelector('#skill-agent-list')
  const supportedAgents = ['claude','codex','opencode','gemini','kimi','codebuddy','dsh','pi','mcode','zcode']
  for (const id of supportedAgents) { const label=document.createElement('label'); const input=document.createElement('input');input.type='checkbox';input.value=id;input.dataset.skillAgent='true';label.append(input,document.createTextNode(id));skillAgents?.append(label) }
  root.querySelector('#skills-form')?.addEventListener('submit',async event=>{event.preventDefault();const status=root.querySelector('#skills-status');const agents=[...root.querySelectorAll('[data-skill-agent]:checked')].map(el=>el.value);const skill={id:editingSkill||skillId(),name:root.querySelector('#skill-name').value,description:root.querySelector('#skill-description').value,agents};try{await rpc('skills.save',{skill});status.textContent='已保存技能配置；不会自动注入普通会话或启动进程。';resetSkill();await loadSkills()}catch(error){status.textContent=`保存失败：${error.message}`}})
  root.querySelector('#skill-new')?.addEventListener('click',resetSkill)
  for (const button of navButtons) button.addEventListener('click', () => open(button.dataset.settingsNav))
  for (const button of root.querySelectorAll('[data-go]')) button.addEventListener('click', () => navigate(button.dataset.go))

  return {appearanceRoot, open, openFromHash, refresh, update, get section() { return current }}
}
