import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import path from 'node:path'
import {fileURLToPath} from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const app = await readFile(path.join(root, 'dist/app.js'), 'utf8')
const collaboration = await readFile(path.join(root, 'dist/lib/collaboration-view.js'), 'utf8')
const mock = await readFile(path.join(root, 'tests/frontend-mock-server.mjs'), 'utf8')

assert.match(app, /\^\(settings\|workspace\|projects\|files\|git\|ports\|commands\|conversations\|messages\|tasks\|squads\|skills\|agents\|agentModels\|provider\|chat\)\\\./, 'RPC allowlist includes skills methods so current session token is attached')
assert.match(collaboration, /rpc\('skills\.list',\{\}\)\.then\(value => \({value}\),error => \({error}\)\)/, 'skills.list failure is isolated from team load')
assert.match(collaboration, /skills = Array\.isArray\(skillResult\.value\?\.skills\) \? skillResult\.value\.skills : \[\]/, 'failed skills.list falls back to an empty catalog')
assert.match(collaboration, /技能目录不可用，已按空目录继续加载团队/, 'skills.list failure has visible status copy')
assert.match(mock, /p\.token!=='fixture-only-token'/, 'mock requires the fixture session token for RPC calls')
for (const method of ['skills.list', 'skills.save', 'skills.delete']) assert.ok(mock.includes(`case '${method}'`), `mock implements ${method}`)
console.log('PASS skills contract: token-gated mock methods, token allowlist, and collaboration fallback')
