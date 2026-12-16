import test from 'node:test';
import assert from 'node:assert/strict';
import {identCells,siteRole,signOutScope} from '../dist/pass-menu-ui.js';

test('the identity mark is a mirrored 7×7 grid that tells people with the same surname apart',()=>{
  const a=identCells('member-a'),b=identCells('member-b');
  assert.equal(a.length,49);assert.deepEqual(identCells('member-a'),a);assert.notDeepEqual(a,b);
  for(let r=0;r<7;r++)for(let c=0;c<7;c++)assert.equal(a[r*7+c],a[r*7+6-c]);
});

test('the menu says what this account is on this site',()=>{
  const machines=[{id:'gpu-1'},{id:'gpu-2'},{id:'gpu-3'}];
  const member={principal:{userId:'u1',role:'user'},users:[{id:'u1',enabled:true,limits:{'gpu-1':4,'gpu-2':2}}],data:{machines}};
  assert.equal(siteRole(member),'STARGATE · 成员 · 已开通 2 台');
  assert.equal(siteRole({...member,users:[{id:'u1',enabled:true,limits:{}}]}),'STARGATE · 成员 · 未开通服务器');
  assert.equal(siteRole({...member,principal:{userId:'u1',role:'admin'}}),'STARGATE · 管理员');
  assert.equal(siteRole(member,{site:'视觉组',team:true}),'视觉组 · 成员');
  assert.equal(siteRole({...member,principal:{userId:'u1',role:'admin'}},{site:'视觉组',team:true}),'视觉组 · 管理员');
  // Our own site with a display name keeps the count of open servers.
  assert.equal(siteRole(member,{site:'示例课题组'}),'示例课题组 · 成员 · 已开通 2 台');
  assert.equal(siteRole({...member,principal:{userId:'u1',role:'admin'}},{site:'示例课题组'}),'示例课题组 · 管理员');
});

test('signing out names its scope: this site only, never the portal or other sites',()=>{
  assert.equal(signOutScope({portal:'https://portal.example'}),'只退出 STARGATE，J4RV1S 门户和 mission 的登录不受影响。');
  assert.equal(signOutScope({}),'只退出这个网站。');
  assert.equal(signOutScope({portal:'https://portal.example',site:'示例课题组'}),'只退出 STARGATE，J4RV1S 门户和 mission 的登录不受影响。','the name never changes what signing out ends');
  assert.equal(signOutScope({team:true,site:'视觉组'}),'只退出视觉组。');
  assert.equal(signOutScope({team:true}),'只退出这个团队站。','a team without a configured name');
  assert.equal(signOutScope({team:true,site:'视觉组',operator:true}),'退出后回到主站。');
});
