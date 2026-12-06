import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {parseGuide,guidePage,chapters} from '../guide.mjs';
test('guide routes wrappers through official launchers and preserves exit codes',async()=>{
 const text=await readFile(new URL('../docs/USER_GUIDE.md',import.meta.url),'utf8');assert.equal(parseGuide(text).size,8);
 assert.deepEqual([...parseGuide(text).keys()],['start','development','training','data','results','queue','workshop','troubleshooting']);
 for(const value of ['研究工具包装器','exec "$HOME/.local/bin/gpuctl" "$@"','GPUQConsole\\bin\\gpuctl.cmd','exit $LASTEXITCODE','包装器由其维护者修改'])assert.ok(text.includes(value),value);
 assert.doesNotMatch(text,/\/data1\/cyx|0e0bdcdb/);const html=await guidePage(chapters[0],'https://portal.example');assert.match(html,/研究工具包装器/);assert.match(html,/https:\/\/portal.example\/gpuctl.mjs/);assert.doesNotMatch(html,/https:\/\/gpu.example.com/);
});
test('a team guide leaves out borrowing, which only our administrators do',async()=>{
 const ours=await guidePage(chapters[2],'https://portal.example'),team=await guidePage(chapters[2],'https://portal.example/plh',true);
 assert.match(ours,/gpuctl borrow run/);assert.doesNotMatch(team,/gpuctl borrow|借用其他团队|其他团队的服务器/);
 assert.match(team,/半张卡算 0\.5 张额度/);assert.match(team,/切片的利用率读不到/);
 const queue=await guidePage(chapters[5],'https://portal.example/plh',true);assert.doesNotMatch(queue,/gpuctl borrow|其他团队的服务器/);
});
