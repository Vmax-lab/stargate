import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {parseGuide,guidePage,guideTarget,chapters,teamChapters} from '../guide.mjs';
test('guide routes wrappers through official launchers and preserves exit codes',async()=>{
 const text=await readFile(new URL('../docs/USER_GUIDE.md',import.meta.url),'utf8');assert.equal(parseGuide(text).size,8);
 assert.deepEqual([...parseGuide(text).keys()],['start','development','training','data','results','queue','workshop','troubleshooting']);
 for(const value of ['研究工具包装器','exec "$HOME/.local/bin/gpuctl" "$@"','GPUQConsole\\bin\\gpuctl.cmd','exit $LASTEXITCODE','包装器由其维护者修改'])assert.ok(text.includes(value),value);
 assert.doesNotMatch(text,/\/data1\/cyx|0e0bdcdb/);const html=await guidePage(chapters[0],'https://portal.example');assert.match(html,/研究工具包装器/);assert.match(html,/https:\/\/portal.example\/gpuctl.mjs/);assert.doesNotMatch(html,/https:\/\/gpu.example.com/);
});
test('a team website gets its own short guide',async()=>{
 const text=await readFile(new URL('../docs/TEAM_GUIDE.md',import.meta.url),'utf8');
 assert.deepEqual([...parseGuide(text,teamChapters).keys()],teamChapters.map(item=>item.id));
 const ours=await guidePage(chapters[2],'https://portal.example');assert.match(ours,/gpuctl borrow run/);
 const pages=await Promise.all([null,...teamChapters].map(chapter=>guidePage(chapter,'https://vision.portal.example',true)));
 for(const html of pages)assert.doesNotMatch(html,/gpuctl borrow|其他团队|统一门户|j4rv1s|创意工坊|研究工具包装器|gpu\.example\.com/);
 assert.match(pages[1],/https:\/\/vision\.portal\.example\/install\.sh/);assert.match(pages[3],/--slice/);
 assert.deepEqual(guideTarget('/guide/queue',true),{redirect:'/guide'});assert.equal(guideTarget('/guide/nope',true),null);assert.deepEqual(guideTarget('/guide/community',true),{redirect:'/guide'});
 assert.deepEqual(guideTarget('/guide/projects',true),{redirect:'/guide/development'});assert.equal(guideTarget('/guide/queue').chapter.id,'queue');
});
