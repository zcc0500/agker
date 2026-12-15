// The loopback mock mirrors the production conversation creation error contract.
export function requireConversationAgent(agents, agent) {
  const reject = (code, message) => { throw Object.assign(new Error(message), {code}) }
  if (typeof agent !== 'string') reject(-32602, 'agent required')
  const candidate = agents.find(item => item.id === agent)
  if (!candidate) reject(-32602, 'unknown agent: ' + agent)
  if (!candidate.capabilities?.conversationAdapter) reject(-32005, 'agent does not support conversations')
  if (!candidate.installed) reject(-32002, 'agent not installed: ' + agent)
  return agent
}
