// First-run readiness: pure evaluation plus a small, reusable status panel.
// It only reads existing RPC payloads. "Installed" never means "authenticated":
// the gateway cannot verify a native account, so that case stays an advisory.
const AGENT_LABELS = {
  claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', gemini: 'Gemini',
  kimi: 'Kimi', codebuddy: 'CodeBuddy', dsh: 'DeepSeek Harness', pi: 'Pi',
  mcode: 'MiniMax Code', zcode: 'ZCode',
}
const CHECK_LABELS = {agent: '智能体', model: '模型与路由', workspace: '项目与工作区'}
const STATUS_LABELS = {ready: '可以开始', attention: '可开始，仍有未验证项', blocking: '需要先处理'}
const ROUTE_AGENTS = new Set(['claude', 'codex'])

export function agentLabel(id) {
  return AGENT_LABELS[id] || id || 'Agent'
}

export function usableAgents(agents) {
  if (!Array.isArray(agents)) return []
  return agents.filter(agent => agent?.installed === true
    && (agent.chatCapable === true || agent.capabilities?.conversationAdapter === true))
}

function action(label, tab) {
  return {label, tab}
}

function providerName(providers, id) {
  return providers.find(provider => provider?.id === id)?.name || id || '服务商'
}

function agentCheck(agents, errors) {
  if (errors.agents) {
    return {
      id: 'agent', state: 'blocking',
      summary: '无法读取本机智能体状态',
      detail: `智能体列表读取失败：${errors.agents}。未确认可用前不会允许新建会话。`,
      action: action('打开智能体', 'agents'),
    }
  }
  const usable = usableAgents(agents)
  if (!usable.length) {
    const installed = Array.isArray(agents) ? agents.filter(agent => agent?.installed) : []
    const installedCopy = installed.length
      ? `已安装 ${installed.length} 个，但没有一个声明了可用的对话驱动（${installed.map(agent => agentLabel(agent.id)).join('、')}）。`
      : '本机尚未安装具备对话驱动的 Agent。安装完成不代表账号已登录。'
    return {
      id: 'agent', state: 'blocking',
      summary: '没有可用的对话智能体',
      detail: `${installedCopy}请先在“智能体”页安装并确认对话驱动；账号登录仍由各 Agent 自己完成。`,
      action: action('打开智能体', 'agents'),
    }
  }
  return {
    id: 'agent', state: 'ok',
    summary: `${usable.length} 个可用：${usable.map(agent => agentLabel(agent.id)).join('、')}`,
    detail: '这里只确认“已安装且有对话驱动”。网关不读取账号登录态，真实模型是否可用仍需由 Agent 自身验证。',
    action: action('管理智能体', 'agents'),
  }
}

function modelCheck({routes, providers, routingStatus, errors}, agent) {
  if (!agent) {
    return {
      id: 'model', state: 'pending',
      summary: '等待选择智能体',
      detail: '选定可用智能体后再检查模型与路由。',
    }
  }
  if (errors.routes || errors.providers || errors.routing) {
    return {
      id: 'model', state: 'attention',
      summary: '模型路由状态未完整读取',
      detail: '无法确认已保存的第三方路由是否仍然有效。原生账号或已存在配置可能仍可用，请打开模型页复核。',
      action: action('打开模型', 'models'),
    }
  }
  if (routingStatus?.environmentPinned) {
    return {
      id: 'model', state: 'attention',
      summary: '上游由环境变量固定',
      detail: '实际请求以服务端环境变量为准；本页保存的第三方路由不会覆盖它。此状态不能证明当前 Agent 兼容该上游或服务可达，首次请求仍可能失败。',
      action: action('查看模型', 'models'),
    }
  }
  const route = (Array.isArray(routes) ? routes : [])
    .find(item => item?.agent === agent && item.providerId)
  if (route) {
    if (!ROUTE_AGENTS.has(agent)) {
      return {
        id: 'model', state: 'blocking',
        summary: '此 Agent 不支持网关模型路由',
        detail: '已保存的第三方路由不会被这个 Agent 使用；网关拒绝静默回退。请在模型页移除错误绑定，并在 Agent 自身确认账号与模型。',
        action: action('检查模型绑定', 'models'),
      }
    }
    const provider = (Array.isArray(providers) ? providers : [])
      .find(item => item?.id === route.providerId)
    const name = providerName(providers, route.providerId)
    if (!route.modelId || typeof route.modelId !== 'string' || !route.modelId.trim()) {
      return {
        id: 'model', state: 'blocking',
        summary: `路由「${name}」缺少模型`,
        detail: '保存的路由没有模型 ID，请求会在启动前被拒绝。请补全路由或改为原生账号。',
        action: action('修复路由', 'models'),
      }
    }
    if (!provider) {
      return {
        id: 'model', state: 'blocking',
        summary: `路由「${name}」的服务商已缺失`,
        detail: '保存的 Agent 路由指向不存在的服务商，原生回退被拒绝。请重新保存路由或删除该绑定。',
        action: action('修复路由', 'models'),
      }
    }
    if (provider.enabled !== true) {
      return {
        id: 'model', state: 'blocking',
        summary: `服务商「${name}」已停用`,
        detail: '该 Agent 已绑定这个停用服务商，下一轮请求会失败。请启用服务商或清除路由。',
        action: action('修复路由', 'models'),
      }
    }
    if (provider.hasKey !== true) {
      return {
        id: 'model', state: 'blocking',
        summary: `服务商「${name}」没有保存密钥`,
        detail: '第三方路由要求服务端已保存凭据。密钥不会回传浏览器；请在模型页重新填写。',
        action: action('修复服务商', 'models'),
      }
    }
    return {
      id: 'model', state: 'ok',
      summary: `${name} · ${route.modelId}`,
      detail: '路由已保存且服务商可用；实际生效时间是下一次 Agent 请求或启动。密钥只保存在服务端，页面不持久化。',
      action: action('查看路由', 'models'),
    }
  }
  const legacy = routingStatus?.legacyDefault
  if (legacy?.state && legacy.state !== 'enabled') {
    const name = legacy.providerId ? `「${providerName(providers, legacy.providerId)}」` : ''
    const copy = {
      disabled: `迁移默认服务商${name}已停用。`,
      missing: `迁移默认服务商${name}已缺失。`,
      unbound: '旧版迁移记录没有绑定服务商。',
    }[legacy.state] || '旧版迁移默认路由不可用。'
    return {
      id: 'model', state: 'blocking',
      summary: '旧版默认路由不可用',
      detail: `${copy}未显式绑定路由时请求会被拒绝；请保存一条可用路由，或在模型页清理旧设置。`,
      action: action('修复路由', 'models'),
    }
  }
  if (legacy?.state === 'enabled') {
    const provider = (Array.isArray(providers) ? providers : [])
      .find(item => item?.id === legacy.providerId)
    if (!provider || provider.enabled !== true || provider.hasKey !== true) {
      return {
        id: 'model', state: 'blocking',
        summary: `迁移默认服务商「${providerName(providers, legacy.providerId)}」不可用`,
        detail: '迁移默认路由仍会被请求使用，但服务商缺失、停用或没有密钥。请修复服务商或保存显式路由。',
        action: action('修复服务商', 'models'),
      }
    }
    return {
      id: 'model', state: 'attention',
      summary: `迁移默认：${provider.name}`,
      detail: '没有单独绑定时会回落到这个服务商；生效时间是下一次请求。建议为 Agent 保存显式路由，避免隐式回退。',
      action: action('改为显式路由', 'models'),
    }
  }
  if (ROUTE_AGENTS.has(agent)) {
    return {
      id: 'model', state: 'attention',
      summary: '使用原生账号，网关未验证登录态',
      detail: '未绑定第三方服务商。网关无法判断原生账号是否已登录或额度可用；若首次对话失败，请先在该 Agent 自己的登录流程中确认。',
      action: action('打开模型', 'models'),
    }
  }
  return {
    id: 'model', state: 'attention',
    summary: '未绑定第三方路由',
    detail: '该 Agent 没有可配置的第三方路由；是否可用取决于它自身的账号与模型配置。',
    action: action('查看模型', 'models'),
  }
}

function workspaceCheck({projects, workspace, errors}) {
  if (errors.projects || errors.workspace) {
    return {
      id: 'workspace', state: 'attention',
      summary: '工作区状态未完整读取',
      detail: '项目登记或工作区权限读取失败。普通聊天不需要项目，但需要文件/Git 时请先修复。',
      action: action('打开工作区', 'workspace'),
    }
  }
  const list = Array.isArray(projects) ? projects : []
  if (!list.length) {
    return {
      id: 'workspace', state: 'ok',
      summary: '未登记项目（可选）',
      detail: '普通聊天不需要绑定项目；只有需要文件、Git 或指定运行目录时，才在“工作区”登记并绑定到某个会话。',
      action: action('登记项目', 'workspace'),
    }
  }
  const roots = Array.isArray(workspace?.roots) ? workspace.roots.length : 0
  return {
    id: 'workspace', state: 'ok',
    summary: `已登记 ${list.length} 个项目`,
    detail: `项目绑定按会话选择，不影响普通聊天。当前允许 ${roots} 个目录根；登记不会扩大服务端权限。`,
    action: action('打开工作区', 'workspace'),
  }
}

export function evaluateReadiness({
  agents = [], routes = [], providers = [], routingStatus = null,
  projects = [], workspace = null, errors = {}, selectedAgent = '',
} = {}) {
  const usable = usableAgents(agents)
  const chosen = usable.some(agent => agent.id === selectedAgent)
    ? selectedAgent
    : usable[0]?.id || ''
  const checks = [
    agentCheck(agents, errors),
    modelCheck({routes, providers, routingStatus, errors}, chosen),
    workspaceCheck({projects, workspace, errors}),
  ]
  const status = checks.some(check => check.state === 'blocking')
    ? 'blocking'
    : checks.some(check => check.state === 'attention') ? 'attention' : 'ready'
  return {
    checks,
    usableAgents: usable.map(agent => agent.id),
    selectedAgent: chosen,
    canStartChat: status !== 'blocking',
    status,
  }
}

function element(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

let panelSequence = 0

export function createReadinessPanel(root, {onAction = () => {}, mode = 'gate'} = {}) {
  if (!root) return {render: () => {}, clear: () => {}}
  const headingId = `readiness-heading-${++panelSequence}`
  function render(model) {
    if (mode === 'gate' && model?.canStartChat) {
      root.hidden = true
      root.replaceChildren()
      return
    }
    const status = model?.status || 'blocking'
    const panel = element('section', 'readiness-panel')
    panel.dataset.state = status
    panel.setAttribute('aria-labelledby', headingId)
    const head = element('div', 'readiness-head')
    const copy = element('div')
    const heading = element('h3', '', mode === 'gate' ? '开始对话前需要处理' : '首启检查')
    heading.id = headingId
    copy.append(heading)
    copy.append(element('p', 'readiness-lead', STATUS_LABELS[status] || STATUS_LABELS.blocking))
    head.append(copy, element('span', 'readiness-badge', STATUS_LABELS[status] || ''))
    panel.append(head)
    const list = element('ul', 'readiness-list')
    for (const check of model?.checks || []) {
      const item = element('li', 'readiness-check')
      item.dataset.readinessCheck = check.id
      item.dataset.state = check.state
      const text = element('div', 'readiness-copy')
      text.append(element('strong', '', CHECK_LABELS[check.id] || check.id))
      text.append(element('span', '', check.summary))
      if (check.detail) text.append(element('small', '', check.detail))
      item.append(text)
      if (check.action) {
        const button = element('button', 'ghost', check.action.label)
        button.type = 'button'
        button.onclick = () => onAction(check.action)
        item.append(button)
      }
      list.append(item)
    }
    panel.append(list)
    if (!model?.canStartChat) {
      panel.append(element('p', 'readiness-foot', '修复标记为“需要先处理”的项目后，新建会话会自动解锁。'))
    }
    root.replaceChildren(panel)
    root.hidden = false
  }
  return {
    render,
    clear() {
      root.replaceChildren()
      root.hidden = true
    },
  }
}
