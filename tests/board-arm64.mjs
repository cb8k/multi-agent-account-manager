import fs from 'node:fs'
import {stripTypeScriptTypes} from 'node:module'
let source=fs.readFileSync('src/board.ts','utf8')
let code=stripTypeScriptTypes(source,{mode:'transform'}).replace(/^import .*$/gm,'')
let {buildBoardSnapshot:build,claimLedgerTask,decideLedgerChoice,ledgerBoardStatus}=await import("data:text/javascript;base64,"+Buffer.from('const t=(s)=>s;\n'+code).toString('base64'))
let agent={providerId:'dot',uuid:'1'}, a={...agent,alias:'Kot'}
const now=Date.now()
const req=(id,content)=>({id,content,role:'user',createdAtMs:now,status:'done'})
const rep=(id,userMsgId,status,content='')=>({id,role:'assistant',sender:agent,status,content,createdAtMs:now,task:{userMsgId},error:status==='error'?'连接超时':null})
const simulate=(msgs,cards=[])=>build({groupChats:[{id:'g',name:'Moon',members:[agent],messages:msgs,taskCards:cards}],accounts:[a],providers:[],externalAgents:[],cueDirectChats:[]})
const cases=[
['interleaved',[req('u1','导出灯箱'),req('u2','渲染视频'),rep('r','u1','waiting_approval')]],
['same member, unrelated errors',[req('u1','导出灯箱'),rep('r','u1','error'),req('u2','渲染视频'),rep('b','u2','error')]],
['acknowledgment',[req('u1','编译相机'),rep('r','u1','done','已交给后台，稍后回复')]],
['old pending',[req('u1','确认灯箱'),rep('r','u1','waiting_approval'),...Array.from({length:300},(_,i)=>req('m'+i,'补充'))]],
['todo',[],[{id:'card',title:'等待分配',status:'todo',createdAtMs:now,updatedAtMs:now,deliverables:[]}]]]
import assert from "node:assert/strict"
import test from "node:test"
const checks=[
  r=>assert.equal(r.tasks[0].title,'导出灯箱'),
  r=>assert.equal(r.counts.error,2),
  r=>{assert.equal(r.counts.done,0);assert.equal(r.counts.replied,1)},
  r=>assert.equal(r.counts.pending,1),
  r=>{assert.equal(r.counts.running,0);assert.equal(r.counts.waiting,1)}
]
cases.forEach(([label,m,c],idx)=>test(label,()=>checks[idx](simulate(m,c))))
test('no unrelated title when source absent',()=>{
 const v=simulate([req('u','其它内容'),rep('r','gone','error')])
 assert.equal(v.tasks[0].title,'未关联任务')
})
test('queued is not executing',()=>{
 const v=simulate([rep('r','u','queued')])
 assert.equal(v.counts.waiting,1);assert.equal(v.counts.running,0)
})
test('only delivered cards count as done',()=>{
 const v=simulate([req('u','灯箱'),rep('r','u','done')],[{id:'c',rootUserMsgId:'u',title:'灯箱',status:'done',updatedAtMs:now,createdAtMs:now,deliverables:[]}])
 assert.equal(v.counts.done,1);assert.equal(v.tasks.length,1)
})
test('one failure duplicated',()=>{
 const v=simulate([rep('r','u','error'),rep('r','u','error')])
 assert.equal(v.counts.error,1)
})
test('old approval in direct chat',()=>{
 const v=build({groupChats:[],accounts:[a],providers:[],externalAgents:[],cueDirectChats:[{providerId:'dot',accountUuid:'1',messages:cases[3][1]}]})
 assert.equal(v.counts.pending,1);assert.equal(v.tasks[0].title,'确认灯箱')
})
test('direct reply has explicit source even without task metadata',()=>{
 const msg=rep('r','u','waiting_approval');delete msg.task;msg.replyToId='src'
 const v=simulate([req('src','原始派活'),req('new','新消息'),msg])
 assert.equal(v.tasks[0].title,'原始派活')
})

const ledger=(over={})=>({id:'lt1',title:'台账任务',assignee:null,assigneeName:'',status:'todo',dueAtMs:null,createdAtMs:now,updatedAtMs:now,progress:[],handoffFrom:null,choices:null,...over})
test('ledger overdue and blocked count as error, review/choices as pending',()=>{
 const v=build({groupChats:[],accounts:[a],providers:[],externalAgents:[],cueDirectChats:[],ledgerTasks:[
  ledger({id:'o',status:'doing',dueAtMs:now-1000}),
  ledger({id:'b',status:'blocked'}),
  ledger({id:'r',status:'review'}),
  ledger({id:'c',status:'doing',choices:{question:'选',options:['甲','乙'],chosen:null}}),
  ledger({id:'d',status:'done'}),
 ]})
 assert.equal(v.counts.error,2);assert.equal(v.counts.pending,2);assert.equal(v.counts.done,1)
})
test('claim prevents double-claim',()=>{
 const tasks=[ledger({assignee:{providerId:'dot',uuid:'1'},assigneeName:'Kot'})]
 assert.ok(claimLedgerTask(tasks,'lt1','muse:2','King',now).error)
 const ok=claimLedgerTask([ledger()],'lt1','muse:2','King',now)
 assert.equal(ok.error,null);assert.equal(ok.tasks[0].status,'doing');assert.equal(ok.tasks[0].assigneeName,'King')
})
test('decide choice records and advances review to done',()=>{
 const tasks=[ledger({status:'review',choices:{question:'发吗',options:['发','不发'],chosen:null}})]
 const out=decideLedgerChoice(tasks,'lt1',0,now)
 assert.equal(out[0].choices.chosen,0);assert.equal(out[0].status,'done')
 assert.equal(decideLedgerChoice(out,'lt1',1,now)[0].choices.chosen,0)
 assert.equal(ledgerBoardStatus(ledger({status:'todo'}),now),'waiting')
})
