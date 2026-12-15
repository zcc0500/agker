// Sequential handoffs, not isolated or parallel agents. All remote content is plain text.
const labels = {running:'执行中',paused:'已暂停',needs_attention:'待处理',review:'等待人工验收',done:'已验收',rejected:'已拒绝',failed:'失败',cancelled:'已停止',cancelling:'停止中'}
const ACTIVE = ['running','paused','needs_attention']
const stepLabels = {running:'执行中',pending:'待执行',queued:'待执行',done:'已完成',completed:'已完成',complete:'已完成',failed:'失败',error:'失败',skipped:'已跳过',cancelled:'已取消'}
const requestId = () => {
  const c = globalThis.crypto
  if (c?.randomUUID) return c.randomUUID()
  if (c?.getRandomValues) {
    const bytes = c.getRandomValues(new Uint8Array(16)); bytes[6] = (bytes[6] & 15) | 64; bytes[8] = (bytes[8] & 63) | 128
    const hex = [...bytes].map(v => v.toString(16).padStart(2,'0')).join('')
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`
  }
  // requestId is a uniqueness key, not a secret or capability token.
  return `${Date.now().toString(36)}-${(++fallbackRequests).toString(36)}-${Math.floor(performance.now() * 1000).toString(36)}`
}
let fallbackRequests = 0
const text = value => value == null ? '' : String(value)
const bytes = value => new TextEncoder().encode(text(value)).length
function bounded(value, max) {
  let result = '', size = 0
  for (const char of text(value)) { const n = bytes(char); if (size + n > max) break; result += char; size += n }
  return result
}
function node(tag, value, className) {
  const el = document.createElement(tag)
  if (value != null) el.textContent = text(value)
  if (className) el.className = className
  return el
}
function button(label, action) { const el = node('button', label, 'ghost'); el.type = 'button'; el.onclick = action; return el }
function time(value) { return Number.isInteger(value) ? new Date(value).toLocaleString() : '时间未记录' }
// The panel must explain why a run stopped instead of only showing a status word.
// Exported so the wording can be checked without a browser.
export function describeRun(item) {
  if (!item) return '暂无运行。配置步骤后启动任务。'
  const label = labels[item.status] || text(item.status), reason = text(item.cancelReason)
  const suffix = reason ? ` · 原因：${reason}` : ''
  if (item.status === 'cancelled') return `已停止${suffix} · 该运行不可继续`
  if (item.status === 'paused' && item.cancelRequested) return `${label}${suffix} · 已请求停止：当前步骤结束后不再继续，且不可恢复`
  if (item.status === 'paused') return `${label}${suffix} · 已完成步骤与输出保留；点「继续」从快照接着执行`
  if (item.status === 'needs_attention') return `${label}${suffix} · 上次步骤结果未知，未自动重跑；请取消该运行后重新启动`
  if (item.status === 'failed') return `${label}${suffix} · 失败即停止，后续步骤未执行`
  return `${label}${item.cancelRequested ? ' · 已请求在当前步骤完成后停止；当前 CLI 可能仍在运行' : ''}`
}

export function createCollaborationView({root, rpc, notify = () => {}, onOpenConversation = () => {}}) {
  const $ = id => root.querySelector(`#${id}`)
  let squads = [], agents = [], projects = [], skills = [], squadId = '', runId = '', run = null, runs = []
  let visible = false, connected = false, timer = null, loading = null, loadToken = 0, epoch = 0, detailEpoch = 0, revision = 0
  let sending = false, creating = false, acting = false, binding = false, pending = null, restored = false
  let projectsReady = false, projectDraft = '', projectError = ''
  // Legacy Squad DTOs retain snake_case; run snapshots are camelCase.
  const boundProject = squad => text(squad?.project_id)
  const canRun = () => projectsReady && projects.some(project => project.id === boundProject(currentSquad()))
  function openRegistration(event) {
    event?.preventDefault()
    document.getElementById('tab-workspace')?.click()
    const form = document.getElementById('ws-register-form')
    if (form) { const section = form.closest('details'); if (section) section.open = true; form.querySelector('input')?.focus() }
  }
  const drafts = new Map()
  const storageKey = 'agker.collaboration.selectedRun'
  let remembered = ''
  try { remembered = localStorage.getItem(storageKey) || '' } catch {}
  const ready = () => visible && connected && !document.hidden
  const currentSquad = () => squads.find(item => item.id === squadId)
  const eligible = () => agents.filter(a => a.installed && a.capabilities?.conversationAdapter)
  const members = () => (currentSquad()?.members || []).filter(id => eligible().some(a => a.id === id))
  const feedback = (message, error = false) => { $('collab-feedback').textContent = message; $('collab-feedback').dataset.error = String(error); if (error) notify(message) }
  const fail = () => feedback('操作未完成。连接恢复后刷新状态；启动请求可按原样重试，不会重复创建。', true)
  function remember(id) { try { if (id) localStorage.setItem(storageKey, id); else localStorage.removeItem(storageKey) } catch {} }
  function controls() {
    const usable = connected && Boolean(squadId) && members().length > 0 && canRun() && !binding && !creating
    $('squad-send').disabled = !usable || sending
    $('squad-send').textContent = sending ? '正在确认启动…' : pending ? '重试原启动请求' : '启动顺序任务'
    $('squad-create').disabled = !connected || creating || !projectsReady || !projects.length
    $('squad-project').disabled = !connected || !squadId || !projectsReady || binding || sending || creating
    $('squad-create-project').disabled = !connected || !projectsReady || creating
    $('squad-project-save').disabled = !connected || !squadId || binding || sending || creating || !projects.some(p => p.id === projectDraft)
    $('squad-project-save').textContent = binding ? '正在绑定…' : '保存项目'
    const canAct = connected && !acting
    // Each control is enabled only for the states it can legally move from.
    $('collab-pause').disabled = !canAct || Boolean(run?.cancelRequested)
    $('collab-resume').disabled = !canAct || Boolean(run?.cancelRequested)
    $('collab-stop').disabled = !canAct || (Boolean(run?.cancelRequested) && run?.status !== 'needs_attention')
    $('collab-action-reason').disabled = !canAct
    $('collab-accept').disabled = $('collab-reject').disabled = !connected || acting
    $('collab-refresh').disabled = !connected
    $('collab-launch-hint').textContent = !canRun() ? '团队需先选择并保存登记项目，才能启动。普通聊天不需要项目。' : pending ? '上次启动结果不确定：重试保持原 requestId；修改输入会开始新的尝试。' : '完成步骤后，最终结果仍需你验收。'
  }
  function draft() {
    if (!drafts.has(squadId)) drafts.set(squadId, {prompt:'', steps:[]})
    return drafts.get(squadId)
  }
  function changed() { revision++; pending = null; controls() }
  function presets() {
    const ids = members()
    return [['规划','分析原始目标和范围，给出可实施的计划与验收标准。'],['实施','参考前序规划，完成目标范围内的工作并记录验证结果和剩余问题。'],['复核','依据原始目标检查前序产出，指出缺陷、验证证据与限制；将最终结论交给人工验收。']].map(([role,instruction],i) => ({agent:ids[i % ids.length] || '',role,instruction}))
  }
  function renderSteps(focusIndex) {
    const list = $('collab-steps'), steps = draft().steps
    list.replaceChildren(...steps.map((step, index) => {
      const li = node('li', null, 'collab-step-editor')
      const top = node('div', null, 'collab-step-heading')
      top.append(node('strong', `第 ${index + 1} 步`))
      const actions = node('div', null, 'collab-actions')
      const move = delta => { const target = index + delta; [steps[index],steps[target]] = [steps[target],steps[index]]; changed(); renderSteps(target) }
      const up = button('上移', () => move(-1)); up.disabled = index === 0; up.setAttribute('aria-label', `上移第 ${index+1} 步`)
      const down = button('下移', () => move(1)); down.disabled = index === steps.length - 1; down.setAttribute('aria-label', `下移第 ${index+1} 步`)
      const remove = button('移除', () => { steps.splice(index,1); changed(); renderSteps(Math.max(0,index-1)) }); remove.setAttribute('aria-label', `移除第 ${index+1} 步`)
      actions.append(up,down,remove); top.append(actions); li.append(top)
      const fields = node('div', null, 'collab-step-fields')
      const select = node('select'); select.id = `collab-step-agent-${index}`; select.setAttribute('aria-label', `第 ${index+1} 步 Agent`)
      for (const id of members()) { const option = node('option', id); option.value = id; select.append(option) }
      if (!members().includes(step.agent)) { const option = node('option', step.agent ? `${step.agent}（不可用）` : '请选择 Agent'); option.value = step.agent; select.prepend(option) }
      select.value = step.agent; select.onchange = () => { step.agent = select.value; changed() }
      const role = node('input'); role.id = `collab-step-role-${index}`; role.value = step.role; role.maxLength = 128; role.required = true; role.setAttribute('aria-label', `第 ${index+1} 步职责`)
      role.oninput = () => { step.role = role.value; changed() }
      for (const [caption, field] of [['Agent',select],['职责',role]]) { const label = node('label',caption); label.htmlFor = field.id; label.append(field); fields.append(label) }
      const instruction = node('textarea'); instruction.id = `collab-step-instruction-${index}`; instruction.rows = 2; instruction.maxLength = 8192; instruction.value = step.instruction
      instruction.setAttribute('aria-label', `第 ${index+1} 步指令`); instruction.oninput = () => { step.instruction = instruction.value; changed() }
      const label = node('label','本步指令'); label.htmlFor = instruction.id; label.append(instruction)
      li.append(fields,label)
      const availableSkills = skills.filter(skill => (skill.agents || []).includes(step.agent))
      const skillBox = node('fieldset'); skillBox.append(node('legend','本步技能（仅记录配置引用，不表示已注入）'))
      if (!availableSkills.length) skillBox.append(node('p','该 Agent 暂无已关联技能；可在设置 → 技能与 MCP 创建或关联。','field-caption'))
      for (const skill of availableSkills) { const skillLabel=node('label');const check=node('input');check.type='checkbox';check.checked=(step.skillRefs||[]).includes(skill.id);check.value=skill.id;check.onchange=()=>{step.skillRefs=step.skillRefs||[];step.skillRefs=check.checked?[...step.skillRefs,skill.id]:step.skillRefs.filter(id=>id!==skill.id);changed()};skillLabel.append(check,document.createTextNode(`${skill.name} — ${skill.description||''}`));skillBox.append(skillLabel) }
      li.append(skillBox,node('p',index === 0 ? '输入来源：原始目标 → 本步职责' : `输入来源：原始目标 + 前 ${index} 步有界输出（参考） → 本步职责`, 'field-caption'))
      return li
    }))
    $('collab-add-step').disabled = steps.length >= 10 || !members().length
    if (focusIndex != null) $(`collab-step-role-${focusIndex}`)?.focus()
  }
  function renderSquads() {
    $('squad-list').replaceChildren(...squads.map(squad => {
      const el = button(squad.name, () => selectSquad(squad.id)); el.dataset.squadId = squad.id; el.setAttribute('aria-pressed', String(squad.id === squadId)); return el
    }))
    if (!squads.length) $('squad-list').append(node('p','先选择 Agent，创建一个团队。','field-caption'))
    $('squad-title').textContent = currentSquad()?.name || '尚未选择团队'
    renderProjects()
  }
  function renderProjects() {
    const selected = $('squad-create-project').value
    for (const [id,value] of [['squad-create-project',selected],['squad-project',projectDraft]]) {
      const select = $(id), placeholder = node('option', projectsReady ? (projects.length ? '请选择登记项目' : '暂无登记项目') : '项目列表不可用')
      placeholder.value = ''; select.replaceChildren(placeholder)
      for (const project of projects) { const option = node('option', `${text(project.name) || project.id} · ${text(project.path)}`); option.value = project.id; select.append(option) }
      select.value = projects.some(p => p.id === value) ? value : ''
    }
    $('squad-register-project').hidden = !projectsReady || projects.length > 0
    const squad = currentSquad(), id = boundProject(squad), project = projects.find(p => p.id === id)
    $('squad-project-status').replaceChildren(node('span', projectError || (!squad ? '选择团队后绑定项目。' : !Object.hasOwn(squad,'project_id') ? '服务端未提供团队 project_id；请确认网关支持项目绑定。' : project ? `已绑定：${text(project.name) || id} · ${text(project.path)}（目录可用性由启动时校验）` : id ? '绑定项目已不在登记列表中，请重新选择并保存。' : '此团队尚未绑定项目；请选择并保存后再运行。')))
    if (squad && !canRun()) $('squad-project-status').append(' ', button('选择登记项目', () => $('squad-project').focus()), ' ', button('前往工作区登记',openRegistration))
    $('squad-project-help').textContent = projectError || '团队运行需要登记项目；普通聊天不需要绑定项目。'
    controls()
  }
  async function bindProject(id, projectId) {
    const updated = await rpc('squads.setProject',{squadId:id,projectId})
    if (updated?.id !== id || boundProject(updated) !== projectId) throw new Error('服务端未返回已保存的 project_id，无法确认绑定。')
    squads = squads.map(s => s.id === id ? updated : s)
    return updated
  }
  function renderAgents() {
    const picked = new Set([...$('agent-picks').querySelectorAll('input:checked')].map(el => el.value))
    $('agent-picks').replaceChildren(...eligible().map(agent => {
      const label = node('label',null,'pick'); const input = node('input'); input.type = 'checkbox'; input.value = agent.id; input.checked = picked.has(agent.id)
      label.append(input,document.createTextNode(text(agent.id))); return label
    }))
    if (!eligible().length) $('agent-picks').append(node('p','没有可用 Agent。请先安装支持对话的 Agent；安装不代表已登录。','field-caption'))
  }
  function renderRunList() {
    const select = $('collab-run-select'); select.replaceChildren()
    if (!runs.length) { const option = node('option','暂无运行'); option.value = ''; select.append(option) }
    for (const item of runs) { const option = node('option',`${labels[item.status] || text(item.status)} · ${time(item.createdAt)} · ${text(item.id)}`); option.value = item.id; select.append(option) }
    select.value = runId
  }
  function details(label, value) { const el = node('details'); el.append(node('summary',label),node('pre',value,'collab-plain')); return el }
  function renderRun() {
    const log = $('squad-log'); log.replaceChildren()
    $('collab-review').hidden = run?.status !== 'review'
    $('collab-pause').hidden = run?.status !== 'running'
    $('collab-resume').hidden = run?.status !== 'paused'
    $('collab-stop').hidden = !ACTIVE.includes(run?.status)
    $('collab-run-status').textContent = describeRun(run)
    $('collab-event-list').replaceChildren()
    if (!run) { controls(); return }
    const snapshot = node('div',null,'collab-project-snapshot')
    snapshot.append(node('p',`冻结项目：${text(run.projectId) || '未记录（旧运行或服务端缺少 projectId）'}`),node('p',`冻结 cwd：${text(run.projectPath) || '未记录（旧运行或服务端缺少 projectPath）'}`),node('p',`冻结分支：${text(run.branch) || '未记录（启动时未取得分支）'}`))
    log.append(snapshot,details('原始目标（本次运行快照）', text(run.prompt)))
    log.append(node('p','以下展示已记录的输入来源，不是完整组装提示词（未存储）。前序输出仅作参考，不授予额外权限。','field-caption'))
    const ordered = [...(run.steps || [])].sort((a,b) => a.position-b.position)
    for (const [index, step] of ordered.entries()) {
      const article = node('article',null,'collab-step-result'); article.dataset.stepId = text(step.id); article.dataset.status = text(step.status)
      const head = node('div',null,'collab-step-heading')
      head.append(node('h5',`第 ${Number.isInteger(step.position) ? step.position + 1 : index + 1} 步 · ${text(step.role)} · ${text(step.agent)}`),node('span',stepLabels[step.status] || labels[step.status] || text(step.status),'collab-step-status'))
      article.append(head,details('冻结的角色指令',text(step.instruction)))
      const frozenSkills=(step.skillRefs||[]).map(id=>skills.find(skill=>skill.id===id)?.name||id)
      article.append(node('p',`冻结技能引用：${frozenSkills.length?frozenSkills.join('、'):'无'}`,'field-caption'))
      const previous = ordered.slice(0,index).map(s => `${text(s.role)} [${text(s.id)}]`).join('、')
      article.append(node('p',previous ? `输入来源：原始目标 + 前序输出参考：${previous}` : '输入来源：原始目标；无前序步骤。','field-caption'))
      const output = text(step.output), error = text(step.error)
      if (output) article.append(node('pre',bounded(output,16384),'collab-plain collab-output'))
      else article.append(node('p','尚无已记录输出。','field-caption'))
      if (error) article.append(node('pre',bounded(error,16384),'collab-plain collab-error'))
      if (step.conversationId) article.append(button('打开本步会话', () => onOpenConversation(step.conversationId,`${text(step.role)} · ${currentSquad()?.name || '团队协作'}`,step.agent)))
      log.append(article)
    }
    for (const event of run.events || []) {
      const li = node('li',`#${text(event.id)} · ${time(event.createdAt)} · ${text(event.kind)}${event.stepId ? ` · 步骤 ${text(event.stepId)}` : ''} · ${text(event.note)}`)
      $('collab-event-list').append(li)
    }
    controls()
  }
  async function selectRun(id) {
    const version = ++detailEpoch, selectedSquad = squadId
    runId = id; run = null; remember(id); $('collab-review-note').value = ''; $('collab-action-reason').value = ''; renderRunList(); renderRun()
    if (!id || !connected) return
    try { const result = await rpc('squads.getRun',{runId:id}); if (version !== detailEpoch || selectedSquad !== squadId || runId !== id || !connected) return; run = result; renderRun() } catch { if (version === detailEpoch) fail() }
  }
  async function listRuns() {
    const selected = squadId, version = epoch
    if (!selected || !connected) return
    const list = await rpc('squads.listRuns',{squadId:selected,limit:30})
    if (selected !== squadId || version !== epoch || !connected) return
    runs = list
    // A refresh must never select the newest run over a deliberate historical selection.
    if (runId && !runs.some(item => item.id === runId) && run) runs.push(run)
    renderRunList()
    if (!runId && runs.length) await selectRun(runs[0].id)
    else if (runId) {
      const id = runId, detailVersion = detailEpoch
      const result = await rpc('squads.getRun',{runId:id})
      if (version !== epoch || detailVersion !== detailEpoch || selected !== squadId || id !== runId || !connected) return
      run = result; renderRun()
    }
  }
  async function selectSquad(id) {
    epoch++; detailEpoch++; squadId = id; runId = ''; run = null; runs = []; pending = null; revision++; projectDraft = boundProject(currentSquad())
    if (!draft().steps.length) draft().steps = presets()
    $('squad-prompt').value = draft().prompt
    $('collab-review-note').value = ''; $('collab-action-reason').value = ''; renderSquads(); renderSteps(); renderRunList(); renderRun(); controls()
    try { await listRuns() } catch { fail() }
  }
  function schedule() { clearTimeout(timer); timer = null; if (ready()) timer = setTimeout(() => { timer = null; void refresh() }, 2000) }
  async function load() {
    if (!connected) return
    if (loading) return loading
    const version = epoch, token = ++loadToken
    loading = (async () => {
      try {
        const [squadList,agentList,projectResult,skillResult] = await Promise.all([rpc('squads.list',{}),rpc('agents.list',{}),rpc('projects.list',{}).then(value => ({value}),error => ({error})),rpc('skills.list',{}).then(value => ({value}),error => ({error}))])
        if (!connected || version !== epoch) return
        squads = squadList; agents = agentList
        skills = Array.isArray(skillResult.value?.skills) ? skillResult.value.skills : []
        let skillStatus = $('collab-skills-status')
        if (!skillStatus) {
          skillStatus = node('p', null, 'field-caption')
          skillStatus.id = 'collab-skills-status'; skillStatus.setAttribute('role', 'status')
          $('collab-feedback').after(skillStatus)
        }
        skillStatus.hidden = !skillResult.error
        skillStatus.textContent = skillResult.error ? `技能目录不可用，已按空目录继续加载团队：${text(skillResult.error.message)}。刷新团队可重试。` : ''
        projectsReady = Array.isArray(projectResult.value)
        projects = projectsReady ? projectResult.value.filter(p => typeof p.id === 'string' && p.id) : []
        projectError = projectsReady ? '' : `登记项目列表不可用：${text(projectResult.error?.message) || '服务端未提供有效 projects.list 列表'}。请刷新重试。`
        if (!projectDraft) projectDraft = boundProject(currentSquad())
        renderAgents()
        if (!restored) {
          restored = true
          if (remembered) {
            try { const saved = await rpc('squads.getRun',{runId:remembered}); if (version !== epoch || !connected) return; if (squads.some(s => s.id === saved.squadId)) { squadId = saved.squadId; runId = saved.id; run = saved } } catch { /* stale local ID is not authoritative */ }
          }
        }
        if (!squadId || !squads.some(s => s.id === squadId)) { await selectSquad(squads[0]?.id || '') }
        else { renderSquads(); if (!$('collab-steps').children.length) { if (!draft().steps.length) draft().steps = presets(); renderSteps() }; await listRuns() }
        controls()
      } catch { fail() }
      finally { if (token === loadToken) loading = null; schedule() }
    })()
    return loading
  }
  async function refresh() {
    if (!ready()) return
    if (loading) { schedule(); return }
    loading = (async () => { try { await listRuns() } catch { fail() } finally { loading = null; schedule() } })()
    return loading
  }
  $('new-squad').onsubmit = async event => {
    event.preventDefault(); if (!connected || creating) return
    const name = $('squad-name').value.trim(), selected = [...$('agent-picks').querySelectorAll('input:checked')].map(el => el.value)
    if (!name || bytes(name) > 128 || !selected.length) { feedback('填写团队名称（最多 128 字节），并至少选择一个 Agent。',true); return }
    const projectId = $('squad-create-project').value
    if (!projectsReady || !projects.some(p => p.id === projectId)) { feedback('先选择登记项目；没有项目时前往工作区登记。',true); $('squad-create-project').focus(); return }
    creating = true; controls()
    let created
    try {
      created = await rpc('squads.create',{name,agents:selected}); squads = [...squads.filter(s => s.id !== created.id),created]
      $('squad-name').value = ''; await selectSquad(created.id)
      await bindProject(created.id,projectId); projectDraft = projectId; renderSquads()
      feedback('团队已创建并绑定项目。编辑每一步职责后启动。')
    } catch (error) { feedback(`${created ? '团队已创建，但项目绑定未确认。请在团队项目设置中重试保存，勿重复创建。' : '创建团队失败。'} ${text(error?.message)}`,true); renderProjects() } finally { creating = false; controls() }
  }
  $('squad-register-project').onclick = openRegistration
  $('squad-project').onchange = () => { projectDraft = $('squad-project').value; controls() }
  $('squad-project-form').onsubmit = async event => {
    event.preventDefault()
    if (!connected || !squadId || binding || sending || creating || !projects.some(p => p.id === projectDraft)) return
    const id = squadId, projectId = projectDraft
    binding = true; controls()
    try { await bindProject(id,projectId); if (id === squadId) { changed(); renderSquads(); feedback('项目绑定已保存；仅影响后续运行。') } }
    catch (error) { feedback(`项目绑定未确认：${text(error?.message) || '服务端不支持或请求失败'}。请刷新核对后重试。`,true) }
    finally { binding = false; controls() }
  }
  $('squad-prompt').maxLength = 32768
  $('squad-prompt').oninput = () => { draft().prompt = $('squad-prompt').value; changed() }
  $('collab-preset').onclick = () => { draft().steps = presets(); changed(); renderSteps(0) }
  $('collab-add-step').onclick = () => { if (draft().steps.length >= 10) return; draft().steps.push({agent:members()[0] || '',role:'',instruction:''}); changed(); renderSteps(draft().steps.length-1) }
  $('collab-run-select').onchange = () => { void selectRun($('collab-run-select').value) }
  $('collab-refresh').onclick = () => { void load() }
  $('squad-compose').onsubmit = async event => {
    event.preventDefault(); if (!connected || !squadId || sending || binding || creating) return
    if (!canRun()) { feedback('团队尚无可用的登记项目绑定；请选择并保存项目后再运行。',true); $('squad-project').focus(); return }
    const input = {squadId,prompt:$('squad-prompt').value,steps:draft().steps.map(({agent,role,instruction,skillRefs=[]}) => ({agent,role,instruction,skillRefs}))}
    if (!input.prompt.trim() || bytes(input.prompt) > 32768 || !input.steps.length || input.steps.length > 10 || input.steps.some(s => !members().includes(s.agent) || !s.role.trim() || bytes(s.role) > 128 || bytes(s.instruction) > 8192)) { feedback('检查输入：任务最多 32768 字节、1–10 步、职责 128 字节、指令 8192 字节；每步选择可用团队 Agent。',true); return }
    const fingerprint = JSON.stringify(input)
    if (!pending || pending.fingerprint !== fingerprint) pending = {fingerprint,params:{...input,requestId:requestId()}}
    const attempt = pending, version = epoch, draftRevision = revision, selection = detailEpoch
    sending = true; controls()
    try {
      const response = await rpc('squads.run',attempt.params)
      if (!response?.accepted || !response.run?.id) throw new Error('invalid start response')
      if (pending === attempt) pending = null
      if (version !== epoch || input.squadId !== squadId) return
      if (draftRevision === revision) feedback(response.duplicate ? '已找回相同启动请求的运行，不会重复执行。' : '已接受任务。后续步骤依次执行，最终等待人工验收。')
      runs = [response.run,...runs.filter(r => r.id !== response.run.id)]
      if (selection === detailEpoch) { runId = response.run.id; run = response.run; detailEpoch++; remember(runId); $('collab-review-note').value = ''; renderRun() }
      renderRunList()
    } catch { if (version === epoch) fail() }
    finally { sending = false; controls(); schedule() }
  }
  async function act(method, params) {
    if (!connected || acting || !run) return
    const id = runId, version = detailEpoch, selected = squadId
    acting = true; controls()
    try {
      const result = await rpc(method,{runId:id,...params})
      if (version !== detailEpoch || id !== runId || selected !== squadId || !connected) return
      run = result; runs = runs.map(r => r.id === id ? result : r); renderRunList(); renderRun()
      const note = method === 'squads.pause' ? '已暂停：当前步骤结束后的新步骤不再派发，已完成结果保留。'
        : method === 'squads.resume' ? '已继续：从持久化快照接着执行，已完成步骤不会被重置。'
        : method === 'squads.cancel' ? (result?.cancelRequested ? '已请求停止：当前步骤结束后不再继续，停止后不可恢复。' : '已取消该运行，之后的步骤不再执行，且不可继续。')
        : '人工验收决议已记录。'
      if (method === 'squads.pause' || method === 'squads.cancel') $('collab-action-reason').value = ''
      feedback(note)
    } catch (error) { feedback(text(error?.message) || '操作未完成。刷新后可重试；暂停与取消不会重复执行已完成步骤。', true) } finally { acting = false; controls() }
  }
  const reason = () => $('collab-action-reason').value.trim() || null
  $('collab-pause').onclick = () => { if (run?.status === 'running') void act('squads.pause',{reason:reason()}) }
  $('collab-resume').onclick = () => { if (run?.status === 'paused') void act('squads.resume',{}) }
  $('collab-stop').onclick = () => { if (ACTIVE.includes(run?.status)) void act('squads.cancel',{reason:reason()}) }
  const review = decision => {
    if (run?.status !== 'review') return
    const note = $('collab-review-note').value
    if ((decision === 'reject' && !note.trim()) || bytes(note) > 4096) { feedback('拒绝时填写原因；验收备注最多 4096 字节。',true); $('collab-review-note').focus(); return }
    void act('squads.review',{decision,note})
  }
  $('collab-review-note').maxLength = 4096
  $('collab-review').onsubmit = event => { event.preventDefault(); review('accept') }
  $('collab-reject').onclick = () => review('reject')
  document.addEventListener('visibilitychange', () => { if (ready()) void refresh(); else { clearTimeout(timer); timer = null } })
  controls()
  return {
    load, refresh,
    setVisible(value) { visible = Boolean(value); if (ready()) void load(); else { clearTimeout(timer); timer = null } },
    connectionChanged(value) { connected = Boolean(value); if (!connected) { epoch++; detailEpoch++; loadToken++; loading = null; clearTimeout(timer); timer = null; feedback('连接已断开。草稿保留在当前页面；恢复连接后刷新运行状态。') }; controls(); if (ready()) void load() },
  }
}
