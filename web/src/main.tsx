import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Api, type AgkerEvent, type ChatItem, type Conversation } from './api';
import './styles.css';
import { ProviderEditor, TemplateEditor } from './editors';
import { MessageText } from './MessageText';
type Page = 'chat' | 'tasks' | 'squad' | 'workspace' | 'settings';
type Row = Record<string, any>;
const api = new Api();
let eventCursor = 0;
const nav: Array<[
    Page,
    string,
    string
]> = [['chat', '会话', '⌁'], ['tasks', '任务', '✓'], ['squad', '团队', '♧'], ['workspace', '工作区', '⌂'], ['settings', '设置', '⚙']];
const settingPages = [['providers', '模型服务商', '连接与模型目录'], ['routing', '模型路由', '为每个 Agent 选择服务商与模型'], ['agents', '智能体', '检测、安装与运行状态'], ['templates', '模板库', '创建模板并绑定多个 Agent'], ['squads', '团队预设', '成员角色与权限'], ['extensions', '技能与 MCP', '本地技能和 MCP 服务器'], ['workspace', '工作区', '允许 Agent 使用的项目根'], ['security', '权限与安全', '访问口令与审批策略'], ['appearance', '外观', '主题、字号与语言'], ['about', '关于与诊断', '版本、端口与自检']] as const;
const agentNames: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode' };
const errText = (error: unknown) => error instanceof Error ? `${error.message}${(error as Error & {
    hint?: string;
}).hint ? ` · ${(error as Error & {
    hint?: string;
}).hint}` : ''}` : String(error);
let appearanceRevision = -1;
function applyAppearance(items: Row) {
    const theme = items['appearance.theme'];
    const revision = Number(theme?.revision ?? 0);
    if (revision < appearanceRevision)
        return;
    appearanceRevision = revision;
    document.documentElement.dataset.theme = theme?.value || 'system';
    document.documentElement.dataset.fontSize = items['appearance.fontSize']?.value || 'medium';
}
function App() {
    const [page, setPage] = useState<Page>('chat');
    const [firstRun, setFirstRun] = useState(false);
    const [authenticated, setAuthenticated] = useState(false);
    const [connected, setConnected] = useState(false);
    const [lastSync, setLastSync] = useState('');
    const [settingsPage, setSettingsPage] = useState('providers');
    const [authReady, setAuthReady] = useState(false);
    const [connectionError, setConnectionError] = useState('');
    useEffect(() => { const navigate = (e: Event) => { setPage('settings'); setSettingsPage((e as CustomEvent<string>).detail); }; window.addEventListener('agker-navigate-settings', navigate); return () => window.removeEventListener('agker-navigate-settings', navigate); }, []);
    useEffect(() => { let alive = true; void (async () => { try {
        const hello = await api.rpc<Row>('system.hello');
        if (!alive)
            return;
        setFirstRun(hello.firstRun);
        const status = await api.rpc<Row>('auth.status');
        if (!alive)
            return;
        setAuthenticated(Boolean(status.role));
        api.csrf = status.csrfToken;
    }
    catch (e) {
        if (alive)
            setConnectionError(`初始化失败：${errText(e)}`);
    }
    finally {
        if (alive)
            setAuthReady(true);
    } })(); return () => { alive = false; }; }, []);
    useEffect(() => { if (!authenticated) return; void api.rpc<Row>('settings.get').then(result => applyAppearance(result.items)).catch(e => setConnectionError(`设置读取失败：${errText(e)}`)); }, [authenticated]);
    useEffect(() => { if (!authReady || !authenticated)
        return; let socket: WebSocket | undefined; let stopped = false; let retry: number | undefined; const connect = () => { if (stopped)
        return; setConnected(false); socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws`); socket.onmessage = (event) => { try {
        const frame = JSON.parse(String(event.data)) as Row;
        if (frame.type === 'server.ready')
            return;
        if (frame.type === 'error') {
            setConnectionError(`事件通道错误：${frame.payload?.message || '协议错误'}`);
            return;
        }
        if (frame.type === 'resync-required') {
            window.dispatchEvent(new CustomEvent('agker-resync'));
            return;
        }
        if (frame.type === 'event') {
            if (frame.seq <= eventCursor)
                return;
            eventCursor = frame.seq;
            window.dispatchEvent(new CustomEvent<AgkerEvent>('agker-event', { detail: frame as AgkerEvent }));
        }
    }
    catch (error) {
        setConnectionError(`无法解析服务端事件：${errText(error)}`);
    } }; socket.onopen = () => { socket?.send(JSON.stringify({ type: 'hello', protocol: 2, since: eventCursor, topics: [] })); setConnected(true); setConnectionError(''); setLastSync(new Date().toLocaleTimeString()); window.dispatchEvent(new CustomEvent('agker-resync')); }; socket.onclose = () => { setConnected(false); if (!stopped) setConnectionError('事件连接已断开，正在重连；恢复后重新读取服务端快照。'); if (!stopped)
        retry = window.setTimeout(connect, 1200); }; socket.onerror = () => socket?.close(); }; connect(); return () => { stopped = true; if (retry)
        clearTimeout(retry); socket?.close(); }; }, [authReady, authenticated, firstRun]);
    if (!authReady)
        return <div className="loading">正在连接 Agker…</div>;
    if (connectionError && !authenticated) return <div className="onboarding"><div role="alert" className="wizard-card">{connectionError}<button className="primary" onClick={() => location.reload()}>重新连接</button></div></div>;
    if (firstRun && !authenticated)
        return <Onboarding onDone={() => { setAuthenticated(true); setFirstRun(false); }}/>;
    if (!authenticated)
        return <Login onLogin={() => setAuthenticated(true)}/>;
    return <>{connectionError && <div role="alert" className="error-card">{connectionError}</div>}<Shell page={page} setPage={setPage} connected={connected} lastSync={lastSync} settingsPage={settingsPage} setSettingsPage={setSettingsPage}/></>;
}
function Onboarding({ onDone }: {
    onDone: () => void;
}) {
    const [step, setStep] = useState(1);
    const [password, setPassword] = useState('');
    const [confirm, setConfirm] = useState('');
    const [error, setError] = useState('');
    const [agents, setAgents] = useState<Row[]>([]);
    const passwordSave = async () => { if (password.length < 8 || password !== confirm) {
        setError('口令至少 8 位，且两次输入必须一致。');
        return;
    } try {
        const submitted = password;
        setPassword(''); setConfirm('');
        await api.rpc('auth.password.set', { password: submitted }, true);
        const status = await api.rpc<Row>('auth.status');
        api.csrf = status.csrfToken;
        await api.login(submitted);
        setError('');
        setStep(2);
    }
    catch (e) {
        setError(errText(e));
    } };
    const detect = async () => { try {
        const current = await api.rpc<Row[]>('agents.list');
        setAgents(current);
        const results = await Promise.all(current.map(a => api.rpc('agents.detect', { agent: a.id }, true)));
        setAgents(await api.rpc<Row[]>('agents.list'));
        setError(results.length ? '已完成 CLI 检测。未安装的 Agent 可在设置中安装；检测不代表已完成登录。' : '当前没有 Agent。');
    }
    catch (e) {
        setError(errText(e));
    } };
    return <div className="onboarding"><div className="wizard-card"><div className="eyebrow">首次启动 · 安全配置</div><h1>把 Agker 配好，开始工作</h1><p className="muted">四步向导只显示后端实际支持的配置。跳过的步骤会留在工作台提醒，不会假装已完成。</p><div className="steps">{['访问口令', '智能体', '模型与路由', '第一个会话'].map((label, i) => <span className={step === i + 1 ? 'current' : step > i + 1 ? 'done' : ''} key={label}><b>{i + 1}</b>{label}</span>)}</div>
  {step === 1 && <section><label>访问口令<input aria-label="访问口令" type="password" autoComplete="new-password" value={password} onChange={e => setPassword(e.target.value)} placeholder="至少 8 位"/></label><label>再次输入<input aria-label="再次输入口令" type="password" autoComplete="new-password" value={confirm} onChange={e => setConfirm(e.target.value)}/></label><button className="primary" onClick={() => void passwordSave()}>保存并继续</button></section>}
  {step === 2 && <section><p>检测当前已安装的 CLI；未安装 Agent 可在「设置 → 智能体」启动真实 npm 安装任务。</p>{agents.map(a => <p className="notice" key={a.id}>{agentNames[a.id] || a.id}：{a.readyState || '待检测'}</p>)}<button className="secondary" onClick={() => void detect()}>检测已安装 Agent</button><div className="wizard-actions"><button className="link" onClick={() => setStep(3)}>稍后设置</button><button className="primary" onClick={() => setStep(3)}>继续</button></div></section>}
  {step === 3 && <section><p>先在设置中新增服务商、保存密钥并为已安装 Agent 配置模型路由；未配置前发送会被服务端明确拒绝。</p><button className="secondary" onClick={() => { onDone(); window.dispatchEvent(new CustomEvent('agker-navigate-settings', { detail: 'providers' })); }}>前往模型服务商设置</button><div className="wizard-actions"><button className="link" onClick={() => setStep(2)}>上一步</button><button className="primary" onClick={() => setStep(4)}>继续</button></div></section>}
  {step === 4 && <section><p>配置完成后创建首个会话。服务端目前不会提供假模型回复；请先安装并登录 Agent、配置支持的 loopback 模型服务商。</p><button className="primary" onClick={onDone}>进入工作台</button></section>}
  {error && <p className="notice" role="status">{error}</p>}</div></div>;
}
function Login({ onLogin }: {
    onLogin: () => void;
}) { const [password, setPassword] = useState(''); const [error, setError] = useState(''); return <div className="onboarding"><form className="wizard-card" onSubmit={e => { e.preventDefault(); const submitted = password; setPassword(''); void api.login(submitted).then(onLogin).catch(e => setError(errText(e))); }}><div className="eyebrow">Agker · 设备登录</div><h1>输入访问口令</h1><label>访问口令<input aria-label="访问口令" type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} autoFocus/></label>{error && <p className="error" role="alert">{error}</p>}<button className="primary">登录</button></form></div>; }
function Shell(p: {
    page: Page;
    setPage: (x: Page) => void;
    connected: boolean;
    lastSync: string;
    settingsPage: string;
    setSettingsPage: (x: string) => void;
}) { useEffect(() => { const handler = (e: Event) => { p.setPage('settings'); p.setSettingsPage((e as CustomEvent<string>).detail); }; window.addEventListener('agker-navigate-settings', handler); return () => window.removeEventListener('agker-navigate-settings', handler); }, []); return <div className="app"><header><div className="brand"><span className="brandmark">A</span><b>Agker</b><span className="crumb">{nav.find(x => x[0] === p.page)?.[1]}</span></div><div className="topstatus"><span className={p.connected ? 'online' : 'offline'}>● {p.connected ? '已连接' : p.lastSync ? `重连中 · 上次同步 ${p.lastSync}` : '连接中'}</span><span>任务与团队暂未接入</span></div></header><div className="layout"><aside>{nav.map(([id, label, icon]) => <button aria-label={label} key={id} className={p.page === id ? 'active' : ''} onClick={() => p.setPage(id)}><i>{icon}</i>{label}</button>)}</aside><main>{p.page === 'chat' ? <Chat connected={p.connected}/> : p.page === 'settings' ? <Settings page={p.settingsPage} setPage={p.setSettingsPage}/> : <Placeholder title={nav.find(x => x[0] === p.page)![1]} kind={p.page}/>}</main></div><nav className="mobile-nav">{nav.map(([id, label, icon]) => <button aria-label={label} key={id} className={p.page === id ? 'active' : ''} onClick={() => p.setPage(id)}><i>{icon}</i><small>{label}</small></button>)}</nav></div>; }
function Chat({ connected }: {
    connected: boolean;
}) {
    const [agents, setAgents] = useState<Row[]>([]);
    const [chats, setChats] = useState<Conversation[]>([]);
    const [selected, setSelected] = useState<Conversation | null>(null);
    const [text, setText] = useState('');
    const [items, setItems] = useState<ChatItem[]>([]);
    const [busy, setBusy] = useState(false);
    const [runState, setRunState] = useState('');
    const [error, setError] = useState('');
    const busyRef = useRef(false);
    const selectionRef = useRef<string | null>(null);
    const snapshotVersion = useRef(0);
    const [newAgent, setNewAgent] = useState('claude');
    const [newTemplate, setNewTemplate] = useState('');
    const [templates, setTemplates] = useState<Row[]>([]);
    const load = useCallback(async () => { const [a, c] = await Promise.all([api.rpc<Row[]>('agents.list'), api.rpc<{
            items: Conversation[];
        }>('chat.list', { limit: 200 })]); setAgents(a); setChats(c.items); setTemplates(await api.rpc<Row[]>('templates.list')); }, []);
    const selectChat = useCallback(async (c: Conversation) => { selectionRef.current = c.id; const version = ++snapshotVersion.current; const fresh = await api.rpc<Conversation>('chat.get', { id: c.id, limit: 200 }); if (selectionRef.current !== c.id || version !== snapshotVersion.current) return; setSelected(fresh); setItems(fresh.items || []); const run = (fresh as Row).runs?.[0]; setRunState(run?.state || ''); const active = ['running', 'stopRequested', 'queued'].includes(run?.state); setBusy(active); busyRef.current = active; if (run?.errorMessage) setError(run.errorMessage); }, []);
    useEffect(() => { void load().catch(e => setError(errText(e))); }, [load]);
    useEffect(() => { if (!selected)
        return; const handle = (event: Event) => { const frame = (event as CustomEvent<AgkerEvent>).detail; if (frame.aggregate?.id !== selected.id)
        return; if (frame.name.startsWith('chat.item.') || frame.name === 'chat.run.state')
        void selectChat(selected).catch(e => setError(errText(e))); if (frame.name === 'chat.run.state') {
        const state = (frame.payload as Row).state;
        setRunState(state);
        if (state === 'completed' || state === 'failed' || state === 'stopped') {
            setBusy(false);
            busyRef.current = false;
        }
        if (state === 'failed')
            setError((frame.payload as Row).error?.message || '回合失败');
    } }; const resync = () => { void selectChat(selected).catch(e => setError(errText(e))); }; window.addEventListener('agker-event', handle); window.addEventListener('agker-resync', resync); return () => { window.removeEventListener('agker-event', handle); window.removeEventListener('agker-resync', resync); }; }, [selected, selectChat]);
    const create = async () => { const candidate = agents.find(a => a.id === newAgent); if (!candidate) {
        setError('还没有 Agent 记录。请先到「设置 → 智能体」检测或安装。');
        return;
    } try {
        const chat = await api.rpc<Conversation>('chat.create', { agent: candidate.id, title: '新会话', ...(newTemplate ? { templateId: newTemplate } : {}) }, true);
        await load();
        await selectChat(chat);
    }
    catch (e) {
        setError(errText(e));
    } };
    const send = async () => { if (!selected || !text.trim() || !connected || busyRef.current)
        return; const body = text; setText(''); setError(''); busyRef.current = true; setBusy(true); try {
        const result = await api.rpc<Row>('chat.send', { id: selected.id, text: body, mode: 'send' }, true);
        setRunState(result.state);
        await selectChat(selected);
    }
    catch (e) {
        setError(errText(e));
        setBusy(false);
        busyRef.current = false;
        setText(body);
    } };
    const stop = async () => { if (!selected)
        return; try {
        const result = await api.rpc<Row>('chat.stop', { id: selected.id }, true);
        setRunState(result.state);
    }
    catch (e) {
        setError(errText(e));
    } };
    const rename = async (c: Conversation) => { const title = window.prompt('会话名称', c.title); if (title === null)
        return; try {
        await api.rpc('chat.rename', { id: c.id, title }, true);
        await load();
        if (selected?.id === c.id)
            await selectChat(c);
    }
    catch (e) {
        setError(errText(e));
    } };
    const remove = async (c: Conversation) => { if (!window.confirm(`删除会话「${c.title || '未命名会话'}」？`))
        return; try {
        await api.rpc('chat.delete', { id: c.id }, true);
        if (selected?.id === c.id) {
            selectionRef.current = null; ++snapshotVersion.current; setSelected(null);
            setItems([]);
        }
        await load();
    }
    catch (e) {
        setError(errText(e));
    } };
    return <div className="chat-page"><section className="chat-list panel"><label>新会话 Agent<select aria-label="新会话 Agent" value={newAgent} onChange={e => { setNewAgent(e.target.value); setNewTemplate(''); }}>{agents.map(a => <option key={a.id} value={a.id}>{a.displayName} · {a.readyState}</option>)}</select></label><label>新会话模板<select aria-label="新会话模板" value={newTemplate} onChange={e => setNewTemplate(e.target.value)}><option value="">不指定模板</option>{templates.filter(t => t.bindings?.some((b: Row) => b.agent === newAgent)).map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label><div className="panel-title"><h2>会话</h2><button aria-label="新建会话" className="iconbtn" onClick={() => void create()}>＋</button></div>{chats.length === 0 ? <Empty title="还没有会话" text="先安装并登录一个 Agent，再配置它的模型路由。" action="新建会话" onClick={() => void create()}/> : chats.map(c => <div className="chat-list-line" key={c.id}><button className="chat-row" onClick={() => void selectChat(c).catch(e => setError(errText(e)))}><b>{c.title || '未命名会话'}</b><small>{agentNames[c.agent] || c.agent}</small></button><button className="tiny-action" aria-label={`${c.title} 重命名`} onClick={() => void rename(c)}>改名</button><button className="tiny-action" aria-label={`${c.title} 删除`} onClick={() => void remove(c)}>删</button></div>)}</section><section className="conversation panel"><div className="conversation-head"><div><h1>{selected?.title || '开始一段工作'}</h1><p>{selected ? `Agent · ${agentNames[selected.agent] || selected.agent}　模型路由由服务端校验` : '创建会话后即可查看服务端事件流'}</p></div><span className="badge">{runState === 'running' ? '生成中' : runState === 'stopRequested' ? '已请求停止' : runState === 'stopped' ? '已停止' : runState === 'failed' ? '失败' : '就绪'}</span></div><div className="messages" role="log" aria-live="polite">{items.length === 0 ? <Empty title="今天要完成什么？" text="会话与消息以服务端事件和持久快照为准。" action="新建会话" onClick={() => void create()}/> : items.map(item => <div className={`message ${item.kind}`} key={item.id}><b>{item.kind === 'user' ? '我' : item.kind === 'error' ? '错误' : item.kind === 'tool' ? `工具 · ${item.body.name || '步骤'}` : 'Agent'}</b><p>{item.kind === 'error' ? `${item.body.code || ''} ${item.body.message || ''} ${item.body.hint || ''}` : item.kind === 'tool' ? `${item.body.state || item.state}${item.body.detail ? ` · ${item.body.detail}` : ''}` : ''}</p>{!['error', 'tool'].includes(item.kind) && <MessageText text={item.body.text || ''} />}</div>)}</div>{error && <div role="alert" className="error-card">{error}</div>}<div className="composer"><textarea aria-label="消息内容" value={text} onChange={e => setText(e.target.value)} onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter')
        void send(); }} placeholder={selected ? '输入消息，Ctrl/⌘ + Enter 发送' : '先新建会话'} disabled={!selected || !connected}/><div className="compose-actions">{busy ? <button className="stop" onClick={() => void stop()}>停止</button> : <span className="muted">{connected ? '消息发送由服务端 Agent 与路由状态决定' : '连接恢复后可发送'}</span>}<button className="primary" onClick={() => void send()} disabled={!selected || !text.trim() || busy || !connected}>发送</button></div></div></section><aside className="context panel"><h3>上下文</h3><p>路由切换只对新回合生效；密钥从不呈现在此处。</p><button className="secondary" onClick={() => window.dispatchEvent(new CustomEvent('agker-navigate-settings', { detail: 'routing' }))}>配置模型路由</button></aside></div>;
}
function Settings({ page, setPage }: {
    page: string;
    setPage: (x: string) => void;
}) { const [q, setQ] = useState(''); const matches = useMemo(() => settingPages.filter(x => (x[1] + x[2]).toLowerCase().includes(q.toLowerCase())), [q]); return <div className="settings"><aside className="settings-nav"><input aria-label="搜索设置" value={q} onChange={e => setQ(e.target.value)} placeholder="⌕ 搜索设置…"/>{[['模型与智能体', ['providers', 'routing', 'agents', 'templates']], ['协作', ['squads', 'extensions']], ['工作区与权限', ['workspace', 'security']], ['外观与系统', ['appearance', 'about']]].map(([group, ids]) => <div className="setting-group" key={String(group)}><b>{String(group)}</b>{matches.filter(x => (ids as string[]).includes(x[0])).map(x => <button className={page === x[0] ? 'active' : ''} onClick={() => setPage(x[0])} key={x[0]}>{x[1]}</button>)}</div>)}</aside><section className="settings-content"><SettingPage key={page} page={page}/></section></div>; }
function SettingPage({ page }: {
    page: string;
}) { const meta = settingPages.find(x => x[0] === page) ?? settingPages[0]; if (page === 'providers')
    return <Providers />; if (page === 'routing')
    return <Routes />; if (page === 'agents')
    return <Agents />; if (page === 'templates')
    return <Templates />; if (page === 'appearance')
    return <Appearance />; return <Placeholder title={meta[1]} kind="settings" detail={`${meta[2]}。后端尚未提供对应 RPC，本页暂不提供伪配置。`}/>; }
function PageHead({ title, text }: {
    title: string;
    text: string;
}) { return <div className="page-head"><div><div className="eyebrow">设置中心</div><h1>{title}</h1><p>{text}</p></div><span className="effect">保存后回读</span></div>; }
function Providers() { const [editing, setEditing] = useState<Row | null>(null); const [items, setItems] = useState<Row[]>([]); const [name, setName] = useState(''); const [kind, setKind] = useState('openai-chat'); const [key, setKey] = useState(''); const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:4791/v1'); const [message, setMessage] = useState(''); const [busy, setBusy] = useState(false); const load = useCallback(async () => setItems(await api.rpc<Row[]>('providers.list')), []); useEffect(() => { void load().catch(e => setMessage(errText(e))); }, [load]); const add = async () => { setBusy(true); try {
    const submittedKey = key; setKey('');
    await api.rpc('providers.create', { name: name || '本地模型', kind, baseUrl, apiKey: submittedKey }, true);
    setKey('');
    setName('');
    setMessage('已保存；密钥不会回读。');
    await load();
}
catch (e) {
    setMessage(errText(e));
}
finally {
    setBusy(false);
} }; const job = async (id: string, method: string) => { try {
    const j = await api.rpc<Row>(method, { id }, true);
    setMessage(`任务已受理：${j.jobId}`);
    const result = await api.waitJob('providers.job', j.jobId);
    await load(); setMessage(result.state === 'succeeded' ? '任务成功：模型目录已回读（不代表推理可用）。' : `任务失败：${result.error?.message || '未知错误'}`);
}
catch (e) {
    setMessage(errText(e));
} }; return <><PageHead title="模型服务商" text="维护兼容端点。密钥只写入服务端，模型目录探测不等于推理验证。"/><div className="cards">{items.map(x => <article className="card" key={x.id}><div className="card-top"><b>{x.name}</b><span className={x.enabled ? 'tag green' : 'tag'}>{x.enabled ? '已启用' : '已停用'}</span></div><p>{x.kind} · {x.baseUrl}</p><small>{x.hasKey ? '密钥已配置（隐藏）' : '未配置密钥'} · {x.routeCount} 个路由引用 · 模型 {x.models?.map((m: Row) => m.modelId).join('、') || '可手动填写'}</small><div className="button-row"><button className="secondary" onClick={() => setEditing(x)}>编辑</button><button className="secondary" onClick={() => void job(x.id, 'providers.test')}>测模型目录</button><button className="secondary" onClick={() => void job(x.id, 'providers.fetchModels')}>拉取模型</button><button className="secondary" onClick={() => void (async () => { try {
    await api.rpc('providers.update', { id: x.id, enabled: !x.enabled, expectedRevision: x.revision }, true);
    await load();
}
catch (e) {
    setMessage(errText(e));
} })()}>{x.enabled ? '停用' : '启用'}</button><button className="secondary" disabled={x.routeCount > 0} title={x.routeCount ? '此服务商仍被路由引用，不能删除' : ''} onClick={() => void (async () => { if (!window.confirm(`删除服务商 ${x.name}？`))
    return; try {
    await api.rpc('providers.delete', { id: x.id }, true);
    await load();
}
catch (e) {
    setMessage(errText(e));
} })()}>删除</button></div></article>)}</div>{editing && <ProviderEditor key={editing.id} api={api} row={editing} done={async () => { await load(); setEditing(null); }} />}<article className="form-card"><h3>新增服务商</h3><div className="form-grid"><label>名称<input value={name} onChange={e => setName(e.target.value)} placeholder="本地模型"/></label><label>协议<select value={kind} onChange={e => setKind(e.target.value)}><option value="openai-chat">OpenAI Chat 兼容</option><option value="openai-responses">OpenAI Responses 兼容</option><option value="anthropic">Anthropic 兼容</option></select></label><label>Base URL<input value={baseUrl} onChange={e => setBaseUrl(e.target.value)}/></label><label>API 密钥（只写）<input type="password" autoComplete="new-password" value={key} onChange={e => setKey(e.target.value)} placeholder="不会被回显"/></label></div><button className="primary" disabled={busy} onClick={() => void add()}>保存服务商</button>{message && <p className="notice" role="status">{message}</p>}</article></>; }
function Routes() { const [rows, setRows] = useState<Row[]>([]); const [providers, setProviders] = useState<Row[]>([]); const [drafts, setDrafts] = useState<Record<string, {
    providerId: string;
    modelId: string;
}>>({}); const [message, setMessage] = useState(''); const load = useCallback(async () => { const [r, p] = await Promise.all([api.rpc<Row[]>('routes.get'), api.rpc<Row[]>('providers.list')]); setRows(r); setProviders(p); setDrafts(Object.fromEntries(['claude', 'codex', 'opencode'].map(agent => { const row = r.find(x => x.agent === agent); return [agent, { providerId: row?.providerId || '', modelId: row?.modelId || '' }]; }))); }, []); useEffect(() => { void load().catch(e => setMessage(errText(e))); }, [load]); const save = async (agent: string) => { const draft = drafts[agent]; if (!draft?.providerId || !draft.modelId.trim()) {
    setMessage('请选择服务商并填写模型 ID。');
    return;
} try {
    const row = rows.find(x => x.agent === agent);
    await api.rpc('routes.set', { agent, ...draft, expectedRevision: row?.revision ?? 0 }, true);
    await load();
    setMessage(`${agent} 路由已保存并回读。`);
}
catch (e) {
    setMessage(errText(e));
} }; return <><PageHead title="模型路由" text="每个 Agent 独立绑定服务商和模型；切换只影响新回合。"/><div className="route-table">{['claude', 'codex', 'opencode'].map(agent => { const d = drafts[agent] || { providerId: '', modelId: '' }; const row = rows.find(x => x.agent === agent); return <div className="route-row" key={agent}><b>{agentNames[agent]}</b><select aria-label={`${agent} 服务商`} value={d.providerId} onChange={e => { const providerId = e.target.value; const provider = providers.find(x => x.id === providerId); setDrafts(old => ({ ...old, [agent]: { providerId, modelId: provider?.models?.[0]?.modelId || old[agent]?.modelId || '' } })); }}><option value="">选择服务商</option>{providers.map(x => <option key={x.id} value={x.id}>{x.name}{x.enabled ? '' : '（停用）'}</option>)}</select><input aria-label={`${agent} 模型 ID`} value={d.modelId} onChange={e => setDrafts(old => ({ ...old, [agent]: { ...d, modelId: e.target.value } }))} placeholder="手动填写模型 ID"/><button className="secondary" onClick={() => void save(agent)}>保存</button><button className="secondary" onClick={() => void load().catch(e => setMessage(errText(e)))}>取消并回读</button><span>{row ? `已绑定 · ${row.modelId}` : '未配置'}</span></div>; })}</div>{message && <p className="notice" role="status">{message}</p>}</>; }
function Agents() { const [items, setItems] = useState<Row[]>([]); const [templates, setTemplates] = useState<Row[]>([]); const [message, setMessage] = useState(''); const load = useCallback(async () => { const [a, t] = await Promise.all([api.rpc<Row[]>('agents.list'), api.rpc<Row[]>('templates.list')]); setItems(a); setTemplates(t); }, []); useEffect(() => { void load().catch(e => setMessage(errText(e))); }, [load]); const action = async (agent: string, method: string) => { try {
    const result = await api.rpc<Row>(method, { agent }, true);
    if (result.jobId) {
        setMessage(`${agent} ${method.split('.')[1]} job ${result.jobId}：${result.state}`);
        const job = await api.waitJob('agents.job', result.jobId);
        setMessage(`${agent} ${job.state}${job.error?.message ? `：${job.error.message}` : ''}`);
    }
    else
        setMessage(`${agent} 检测完成：${result.readyState}`);
    await load();
}
catch (e) {
    setMessage(errText(e));
} }; const bind = async (agent: string, templateId: string) => { try {
    await api.rpc('templates.bind', { agent, templateId }, true);
    await load();
}
catch (e) {
    setMessage(errText(e));
} }; return <><PageHead title="智能体" text="状态来自服务端 CLI 检测。安装通过服务端私有 npm job 执行。"/><div className="cards">{items.map(a => <article className="card" key={a.id}><div className="card-top"><b>{a.displayName || a.id}</b><span className="tag">{a.readyState}</span></div><p>版本：{a.version || '未检测'} · {a.route ? `路由 ${a.route.modelId}` : '无路由'}</p>{a.lastError && <p className="error">{a.lastError}</p>}<div className="button-row"><button className="secondary" onClick={() => void action(a.id, 'agents.detect')}>检测</button><button className="secondary" onClick={() => void action(a.id, a.installState === 'missing' ? 'agents.install' : 'agents.update')}>{a.installState === 'missing' ? '安装' : '更新'}</button><button className="secondary" disabled={a.installState === 'missing'} onClick={() => void action(a.id, 'agents.uninstall')}>卸载</button></div><label>绑定模板（可多选）<select aria-label={`${a.id} 添加模板`} value="" onChange={e => { if (e.target.value)
    void bind(a.id, e.target.value); }}><option value="">添加模板…</option>{templates.filter(t => !a.templates?.some((b: Row) => b.id === t.id)).map(t => <option value={t.id} key={t.id}>{t.name}</option>)}</select></label><div className="template-chips">{a.templates?.map((t: Row) => <span className="tag" key={t.id}>{templates.find(x => x.id === t.id)?.name || t.id}{t.isDefault ? ' · 默认' : ''}<button aria-label={`${t.id} 设为默认模板`} onClick={() => void (async () => { try {
    await api.rpc('agents.setDefaultTemplate', { agent: a.id, templateId: t.id }, true);
    await load();
}
catch (e) {
    setMessage(errText(e));
} })()}>设默认</button><button aria-label={`${t.id} 解除绑定`} onClick={() => void (async () => { try {
    await api.rpc('templates.unbind', { agent: a.id, templateId: t.id }, true);
    await load();
}
catch (e) {
    setMessage(errText(e));
} })()}>×</button></span>)}</div></article>)}</div>{message && <p className="notice" role="status">{message}</p>}</>; }
function Templates() { const [editing, setEditing] = useState<Row | null>(null); const [items, setItems] = useState<Row[]>([]); const [agents, setAgents] = useState<Row[]>([]); const [name, setName] = useState(''); const [role, setRole] = useState('implementer'); const [prompt, setPrompt] = useState(''); const [message, setMessage] = useState(''); const load = useCallback(async () => { const [t, a] = await Promise.all([api.rpc<Row[]>('templates.list'), api.rpc<Row[]>('agents.list')]); setItems(t); setAgents(a); }, []); useEffect(() => { void load().catch(e => setMessage(errText(e))); }, [load]); const create = async () => { try {
    await api.rpc('templates.create', { name: name || '我的模板', role, systemPrompt: prompt || '按角色完成用户明确分配的工作。', capability: role === 'explorer' || role === 'reviewer' ? 'readOnly' : 'develop', toolGroups: [] }, true);
    setName('');
    setPrompt('');
    setMessage('模板已创建。');
    await load();
}
catch (e) {
    setMessage(errText(e));
} }; const bind = async (templateId: string, agent: string) => { try {
    await api.rpc('templates.bind', { templateId, agent }, true);
    await load();
}
catch (e) {
    setMessage(errText(e));
} }; return <><PageHead title="模板库" text="内置模板可复制；模板可分配给多个 Agent，每个 Agent 可绑定多个模板。"/><div className="cards">{items.map(t => <article className="card" key={t.id}><div className="card-top"><b>{t.name}</b><span className="tag">{t.builtin ? '内置' : '自定义'}</span></div><p>{t.role} · {t.capability}</p><small>绑定：{t.bindings?.map((b: Row) => `${b.agent}${b.isDefault ? '（默认）' : ''}`).join('、') || '暂无'}</small><div className="button-row"><select aria-label={`${t.name} 绑定 Agent`} value="" onChange={e => { if (e.target.value)
    void bind(t.id, e.target.value); }}><option value="">分配给 Agent…</option>{agents.map(a => <option value={a.id} key={a.id}>{agentNames[a.id] || a.id}</option>)}</select>{!t.builtin && <><button className="secondary" onClick={() => setEditing(t)}>编辑</button><button className="secondary" disabled={t.bindings.length > 0} title={t.bindings.length ? "先解除 Agent 绑定再删除" : ""} onClick={() => { if (!window.confirm(`删除模板 ${t.name}？`)) return; void api.rpc("templates.delete", { id: t.id }, true).then(load).catch(e => setMessage(errText(e))); }}>删除</button></>}{<button className="secondary" onClick={() => void (async () => { try {
    await api.rpc('templates.duplicate', { id: t.id }, true);
    await load();
}
catch (e) {
    setMessage(errText(e));
} })()}>复制</button>}</div></article>)}</div>{editing && <TemplateEditor key={editing.id} api={api} row={editing} done={async () => { await load(); setEditing(null); }} />}<article className="form-card"><h3>新建模板</h3><div className="form-grid"><label>名称<input aria-label="模板名称" value={name} onChange={e => setName(e.target.value)} placeholder="例如：代码审查"/></label><label>角色<input value={role} onChange={e => setRole(e.target.value)}/></label><label className="wide">系统提示词<textarea value={prompt} onChange={e => setPrompt(e.target.value)} placeholder="描述这个模板的工作方式"/></label></div><button className="primary" onClick={() => void create()}>创建模板</button></article>{message && <p className="notice" role="status">{message}</p>}</>; }
function Appearance() { const defaults = { 'appearance.theme': 'system', 'appearance.fontSize': 'medium', 'appearance.language': 'zh-CN' }; const revisions = useRef<Record<string, number>>({}); const [draft, setDraft] = useState(defaults); const [message, setMessage] = useState(''); const read = useCallback(async () => { const result = await api.rpc<Row>('settings.get'); const next = { 'appearance.theme': result.items['appearance.theme']?.value || 'system', 'appearance.fontSize': result.items['appearance.fontSize']?.value || 'medium', 'appearance.language': result.items['appearance.language']?.value || 'zh-CN' }; revisions.current = Object.fromEntries(Object.keys(next).map(key => [key, result.items[key]?.revision ?? 0])); setDraft(next); applyAppearance(result.items); }, []); useEffect(() => { void read().catch(e => setMessage(errText(e))); }, [read]); const save = async () => { try {
    await api.rpc('settings.set', { values: draft, expectedRevision: revisions.current }, true);
    await read();
    setMessage('已保存并回读。');
}
catch (e) {
    setMessage(errText(e));
} }; const cancel = async () => { try {
    await read();
    setMessage('已取消并从服务端回读。');
}
catch (e) {
    setMessage(errText(e));
} }; return <><PageHead title="外观" text="改动留在本地草稿；保存后才写入服务端，取消会重新读取已保存值。"/>{Object.entries(draft).map(([key, value]) => <label className="setting-field" key={key}>{key === 'appearance.theme' ? '主题' : key === 'appearance.fontSize' ? '字号' : '语言'}<select aria-label={key === 'appearance.theme' ? '主题' : key === 'appearance.fontSize' ? '字号' : '语言'} value={value} onChange={e => setDraft(old => ({ ...old, [key]: e.target.value }))}>{(key.endsWith('theme') ? [['system', '跟随系统'], ['light', '浅色'], ['dark', '深色']] : key.endsWith('fontSize') ? [['small', '小'], ['medium', '中'], ['large', '大']] : [['zh-CN', '简体中文']]).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select><small>生效时机：立即</small></label>)}<div className="button-row"><button className="primary" onClick={() => void save()}>保存</button><button className="secondary" onClick={() => void cancel()}>取消并回读</button></div>{message && <p className="notice" role="status">{message}</p>}</>; }
function Placeholder({ title, kind, detail }: {
    title: string;
    kind: string;
    detail?: string;
}) { return <div className="placeholder"><div className="placeholder-icon">{kind === 'tasks' ? '✓' : kind === 'squad' ? '♧' : '⌂'}</div><h1>{title}</h1><p>{detail || '当前版本尚无该领域的服务端 RPC；不展示模拟数据。可继续使用会话与已接入的设置页面。'}</p><span className="tag">后端接口尚未实现 · 此功能待开发</span></div>; }
function Empty({ title, text, action, onClick }: {
    title: string;
    text: string;
    action: string;
    onClick: () => void;
}) { return <div className="empty"><div className="empty-icon">○</div><h2>{title}</h2><p>{text}</p><button className="primary" onClick={onClick}>{action}</button></div>; }
createRoot(document.getElementById('root')!).render(<App />);
