import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {requireConversationAgent} from './conversation-gate.mjs'
const agents=[
 {id:'adapter',installed:true,capabilities:{conversationAdapter:true}},
 {id:'uninstalled',installed:false,capabilities:{conversationAdapter:true}},
 {id:'unsupported',installed:true,capabilities:{conversationAdapter:false}},
]
function rejects(id,code){assert.throws(()=>requireConversationAgent(agents,id),e=>e.code===code)}
rejects('unknown',-32602)
rejects('uninstalled',-32002)
rejects('unsupported',-32005)
assert.equal(requireConversationAgent(agents,'adapter'),'adapter')
for(const source of ['crates/agker-web/src/main.rs']){
 const rust=await readFile(new URL('../'+source,import.meta.url),'utf8')
 assert.match(rust,/fn conversation_agent/)
 assert.match(rust,/fn validate_conversation_agent/)
 assert.equal((rust.match(/conversation_agent\(app, params\)/g)||[]).length,2,'ordinary and task discussion creates share validation')
}
console.log('PASS conversation gate: unknown, uninstalled, unsupported, valid, shared backend contract')
