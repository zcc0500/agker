import { useState } from 'react';

/** Safe Markdown subset. Raw HTML remains escaped by React. */
export function MessageText({ text }: { text: string }) {
  const [notice, setNotice] = useState('');
  return <>{text.split(/(```[\s\S]*?```)/g).map((part, i) => {
    if (part.startsWith('```')) {
      const code = part.replace(/^```[^\n]*\n?/, '').replace(/```$/, '');
      return <div key={i}><button className="tiny-action" onClick={() => void navigator.clipboard.writeText(code).then(() => setNotice('代码已复制')).catch(() => setNotice('剪贴板不可用，请手动选择代码'))}>复制代码</button><pre><code>{code}</code></pre></div>;
    }
    return <div key={i}>{part.split('\n').map((line, j) => <p key={j}>{line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((token, k) => token.startsWith('**') ? <strong key={k}>{token.slice(2, -2)}</strong> : token.startsWith('`') ? <code key={k}>{token.slice(1, -1)}</code> : token.replace(/^#{1,6} /, ''))}</p>)}</div>;
  })}{notice && <small role="status">{notice}</small>}</>;
}
