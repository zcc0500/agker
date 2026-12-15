// Pure readiness contract tests. No browser, network, database or real Agent.
import assert from 'node:assert/strict'
import {evaluateReadiness, usableAgents} from '../dist/lib/readiness.js'

const claude = {
  id: 'claude', installed: true, chatCapable: true,
  capabilities: {conversationAdapter: true, thirdPartyProviderAdapter: true},
}
const pi = {
  id: 'pi', installed: true, chatCapable: false,
  capabilities: {conversationAdapter: false, thirdPartyProviderAdapter: false},
}
const missing = {id: 'codex', installed: false, chatCapable: true, capabilities: {conversationAdapter: true}}
let passed = 0
function ok(value, message) {
  assert.ok(value, message)
  console.log(`PASS ${++passed} ${message}`)
}

ok(usableAgents([claude, pi, missing]).length === 1, 'only installed chat-capable agents are usable')

const noAgent = evaluateReadiness({agents: [pi, missing], selectedAgent: 'claude'})
ok(noAgent.status === 'blocking' && !noAgent.canStartChat, 'no chat-capable agent blocks new conversations')
ok(noAgent.checks.find(check => check.id === 'agent').state === 'blocking', 'agent check explains the block')
ok(noAgent.checks.find(check => check.id === 'model').state === 'pending', 'model check waits without an agent')

const native = evaluateReadiness({agents: [claude], selectedAgent: 'claude'})
ok(native.canStartChat, 'installed agent with native account can start an advisory chat')
ok(native.checks.find(check => check.id === 'model').state === 'attention', 'native login stays unverified, not falsely ready')
ok(native.checks.find(check => check.id === 'workspace').state === 'ok', 'no project is fine for ordinary chat')
ok(native.checks.find(check => check.id === 'workspace').detail.includes('不需要绑定项目'), 'workspace copy says project binding is optional')

const routeBase = {agent: 'claude', providerId: 'p1', modelId: 'm1'}
const provider = {id: 'p1', name: 'Provider One', enabled: true, hasKey: true}
const routed = evaluateReadiness({agents: [claude], routes: [routeBase], providers: [provider], selectedAgent: 'claude'})
ok(routed.canStartChat && routed.checks.find(check => check.id === 'model').state === 'ok', 'valid explicit route is ready')

const missingProvider = evaluateReadiness({agents: [claude], routes: [routeBase], providers: [], selectedAgent: 'claude'})
ok(!missingProvider.canStartChat, 'route pointing at a missing provider blocks a known-failing chat')

const disabledProvider = evaluateReadiness({agents: [claude], routes: [routeBase], providers: [{...provider, enabled: false}], selectedAgent: 'claude'})
ok(!disabledProvider.canStartChat, 'disabled provider blocks a known-failing chat')

const keylessProvider = evaluateReadiness({agents: [claude], routes: [routeBase], providers: [{...provider, hasKey: false}], selectedAgent: 'claude'})
ok(!keylessProvider.canStartChat, 'provider without a saved key blocks the route')

const unboundLegacy = evaluateReadiness({
  agents: [claude], selectedAgent: 'claude',
  routingStatus: {environmentPinned: false, legacyDefault: {providerId: '', state: 'unbound'}},
})
ok(!unboundLegacy.canStartChat, 'unbound legacy routing blocks instead of silently falling back')

const pinned = evaluateReadiness({
  agents: [claude], selectedAgent: 'claude',
  providers: [provider], routingStatus: {environmentPinned: true},
})
ok(pinned.canStartChat && pinned.checks.find(check => check.id === 'model').state === 'attention', 'environment-pinned upstream is advisory and cannot be overridden in the page')

const projects = evaluateReadiness({
  agents: [claude], selectedAgent: 'claude',
  projects: [{id: 'p', name: 'Project'}], workspace: {roots: [{id: 'root-1', path: '/tmp'}]},
})
ok(projects.checks.find(check => check.id === 'workspace').summary.includes('1 个项目'), 'project count is reported without gating chat')

const brokenAgents = evaluateReadiness({agents: [], errors: {agents: 'gateway offline'}})
ok(!brokenAgents.canStartChat, 'agent-list failure is blocking, not optimistic')

const workspaceError = evaluateReadiness({agents: [claude], selectedAgent: 'claude', errors: {projects: 'denied'}})
ok(workspaceError.canStartChat, 'workspace read failure does not block a chat that needs no project')
ok(workspaceError.checks.find(check => check.id === 'workspace').state === 'attention', 'workspace read failure is surfaced as attention')

console.log(`PASS readiness unit: ${passed} assertions`)
