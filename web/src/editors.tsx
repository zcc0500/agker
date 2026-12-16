import { useState } from 'react';
import { Api } from './api';

type Row = Record<string, any>;
const errorText = (e: unknown) => e instanceof Error ? e.message : String(e);

/** Editors only keep drafts in component memory; secrets are cleared before the request. */
export function ProviderEditor({ api, row, done }: { api: Api; row: Row; done: () => Promise<void> }) {
  const [name, setName] = useState(row.name);
  const [baseUrl, setBaseUrl] = useState(row.baseUrl);
  const [key, setKey] = useState('');
  const [message, setMessage] = useState('');
  const save = async () => {
    const secret = key; setKey('');
    try { await api.rpc('providers.update', { id: row.id, name, baseUrl, expectedRevision: row.revision, ...(secret ? { apiKey: secret } : {}) }, true); await done(); }
    catch (e) { setMessage(errorText(e)); }
  };
  return <div className="editor"><h3>编辑服务商草稿</h3><label>服务商名称<input value={name} onChange={e => setName(e.target.value)} /></label><label>服务商 Base URL<input value={baseUrl} onChange={e => setBaseUrl(e.target.value)} /></label><label>替换密钥（留空保留）<input type="password" autoComplete="new-password" value={key} onChange={e => setKey(e.target.value)} /></label><div className="button-row"><button className="primary" onClick={() => void save()}>保存修改</button><button className="secondary" onClick={() => void done().catch(e => setMessage(errorText(e)))}>取消并回读</button></div>{message && <p role="alert">{message}</p>}</div>;
}

export function TemplateEditor({ api, row, done }: { api: Api; row: Row; done: () => Promise<void> }) {
  const [name, setName] = useState(row.name);
  const [systemPrompt, setPrompt] = useState(row.systemPrompt);
  const [message, setMessage] = useState('');
  const save = async () => {
    try { await api.rpc('templates.update', { ...row, name, systemPrompt, expectedRevision: row.revision }, true); await done(); }
    catch (e) { setMessage(errorText(e)); }
  };
  return <div className="editor"><h3>编辑模板草稿</h3><label>编辑模板名称<input value={name} onChange={e => setName(e.target.value)} /></label><label>编辑系统提示词<textarea value={systemPrompt} onChange={e => setPrompt(e.target.value)} /></label><div className="button-row"><button className="primary" onClick={() => void save()}>保存修改</button><button className="secondary" onClick={() => void done().catch(e => setMessage(errorText(e)))}>取消并回读</button></div>{message && <p role="alert">{message}</p>}</div>;
}
