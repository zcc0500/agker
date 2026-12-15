// Browser-free contract for the team-panel status wording. No DOM, no provider, no CLI.
import assert from 'node:assert/strict'
import {describeRun} from '../dist/lib/collaboration-view.js'

assert.equal(describeRun(null),'暂无运行。配置步骤后启动任务。')

const paused = describeRun({status:'paused',cancelReason:'维护窗口'})
assert.match(paused,/^已暂停/)
assert.match(paused,/维护窗口/)
assert.match(paused,/已完成步骤与输出保留/)
assert.match(paused,/继续/)

const stoppingPaused = describeRun({status:'paused',cancelRequested:true,cancelReason:'需求取消'})
assert.match(stoppingPaused,/已请求停止/)
assert.match(stoppingPaused,/不可恢复/)
assert.doesNotMatch(stoppingPaused,/从快照/)

const attention = describeRun({status:'needs_attention'})
assert.match(attention,/^待处理/)
assert.match(attention,/未自动重跑/)
assert.match(attention,/取消/)

const cancelled = describeRun({status:'cancelled',cancelReason:'需求取消'})
assert.match(cancelled,/^已停止/)
assert.match(cancelled,/需求取消/)
assert.match(cancelled,/不可继续/)
assert.doesNotMatch(cancelled,/继续」/)
assert.doesNotMatch(cancelled,/从快照/)

const failed = describeRun({status:'failed',cancelReason:'provider exploded'})
assert.match(failed,/^失败/)
assert.match(failed,/后续步骤未执行/)
assert.match(failed,/provider exploded/)

const stopping = describeRun({status:'running',cancelRequested:true})
assert.match(stopping,/^执行中/)
assert.match(stopping,/已请求在当前步骤完成后停止/)

assert.equal(describeRun({status:'running',cancelRequested:false}),'执行中')
// Unknown statuses fall back to the raw value instead of disappearing.
assert.equal(describeRun({status:'weird'}),'weird')
console.log('PASS collaboration status wording: paused keeps results, needs-attention never auto-retries, cancel is terminal, reasons stay visible')
