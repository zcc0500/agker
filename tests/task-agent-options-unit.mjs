import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..')
const app=await readFile(path.join(root,'dist/app.js'),'utf8')
const taskView=await readFile(path.join(root,'dist/task-view.js'),'utf8')
assert.ok(app.includes('agents.filter(agent => agent.installed && agent.capabilities?.conversationAdapter)'),'task-create options must exclude uninstalled Agents')
assert.ok(taskView.includes('agents.filter(a=>a.installed&&a.capabilities?.conversationAdapter)'),'task edit options must exclude uninstalled Agents')
assert.ok(taskView.includes('unavailable.disabled=true'),'persisted unavailable Agent is retained as disabled, not selectable')
console.log('PASS task Agent options only allow installed conversation-capable Agents; persisted unavailable selection is disabled')
