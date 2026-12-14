import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {apply} from '../index.mjs';

test('低水位 25 次追加时立即折叠 3 轮外旧工具输出，变化的运行摘要只走尾部',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dsh-prefix-'));
  try{
    const governor=apply({
      workingDirectory:{current:()=>root},tools:{register(){}},systemPrompt:{section(){}},on(){},
    },{archiveRoot:join(root,'cold')});
    const messages=[];
    const note='这是实测确认的设定正文，保留所有字符和换行。\n'.repeat(95);
    for(let turn=0;turn<25;turn++){
      const id='lookup-'+turn;
      messages.push({role:'user',content:[{type:'text',text:'读取并核对当前项目的合成说明。'}]},
        {role:'assistant',content:[{type:'tool-call',id,name:'read_file',arguments:'{"file_path":"说明.md"}'}]},
        {role:'tool',toolCallId:id,content:[{type:'text',text:note+turn}]});
      const dynamic={role:'user',source:{kind:'runtime-context'},content:[{type:'text',text:'最新校验时间 '+turn}]};
      const result=await governor.prepareRequest({sessionId:'prefix-check',contextWindow:500000,
        appendOnlyHistory:true,messages:[dynamic,...messages]});
      assert.equal(result.dshTailContext,'最新校验时间 '+turn);
      if(turn<3){
        assert.deepEqual(result.messages,messages);
      }else{
        const oldestTool=result.messages.find(m=>m.role==='tool'&&m.toolCallId==='lookup-0');
        assert.match(oldestTool.content[0].text,/^\[Folded read_file\(说明\.md\), .*recall=rec_/u);
        const latestTool=result.messages.find(m=>m.role==='tool'&&m.toolCallId===id);
        assert.equal(latestTool.content[0].text,note+turn);
      }
    }
    assert.equal(governor.recall('prefix-check',{query:'说明.md'}).found,true);
  }finally{await rm(root,{recursive:true,force:true});}
});

test('追加新轮次时持续折叠 3 轮外历史输出并保留最近 3 轮完整内容',async()=>{
  const root=await mkdtemp(join(tmpdir(),'dsh-prefix-watermark-'));
  try{
    const governor=apply({
      workingDirectory:{current:()=>root},tools:{register(){}},systemPrompt:{section(){}},on(){},
    },{archiveRoot:join(root,'cold')});
    const messages=[];
    for(let turn=0;turn<5;turn++){
      const id='read-'+turn;
      messages.push({role:'user',content:[{type:'text',text:'核对合成测试文档。'}]},
        {role:'assistant',content:[{type:'tool-call',id,name:'read_file',arguments:'{"file_path":"文档.md"}'}]},
        {role:'tool',toolCallId:id,content:[{type:'text',text:'合成文档内容保留在原始记录。'.repeat(100)+turn}]});
    }
    const first=await governor.prepareRequest({sessionId:'watermark-check',appendOnlyHistory:true,
      contextWindow:4096,messages});
    assert.match(first.messages[2].content[0].text,/^\[Folded read_file/u);
    assert.match(first.messages[5].content[0].text,/^\[Folded read_file/u);
    assert.doesNotMatch(first.messages[8].content[0].text,/^\[Folded /u);
    const appended={role:'user',content:[{type:'text',text:'继续核对后续配置。'}]};
    const second=await governor.prepareRequest({sessionId:'watermark-check',appendOnlyHistory:true,
      contextWindow:500000,messages:[...messages,appended]});
    assert.match(second.messages[2].content[0].text,/^\[Folded read_file/u);
    assert.match(second.messages[8].content[0].text,/^\[Folded read_file/u);
    assert.doesNotMatch(second.messages[11].content[0].text,/^\[Folded /u);
    assert.equal(second.messages.at(-1).content[0].text,'继续核对后续配置。');
  }finally{await rm(root,{recursive:true,force:true});}
});
