import test from 'node:test';
import assert from 'node:assert/strict';
import {identCells,siteRole,signOutText} from '../dist/pass-menu-ui.js';

test('the identity mark is a mirrored 7×7 grid that tells people with the same surname apart',()=>{
  const a=identCells('member-a'),b=identCells('member-b');
  assert.equal(a.length,49);assert.deepEqual(identCells('member-a'),a);assert.notDeepEqual(a,b);
  for(let r=0;r<7;r++)for(let c=0;c<7;c++)assert.equal(a[r*7+c],a[r*7+6-c]);
});

test('the menu says what this account is on this site',()=>{
  const machines=[{id:'gpu-1'},{id:'gpu-2'},{id:'gpu-3'}];
  const member={principal:{userId:'u1',role:'user'},users:[{id:'u1',enabled:true,limits:{'gpu-1':4,'gpu-2':2}}],data:{machines}};
  assert.equal(siteRole(member),'成员 · 已开通 2 台');
  assert.equal(siteRole({...member,users:[{id:'u1',enabled:true,limits:{}}]}),'成员 · 未开通服务器');
  assert.equal(siteRole({...member,principal:{userId:'u1',role:'admin'}}),'管理员');
  assert.equal(siteRole(member,{team:true}),'成员','a team site has no count of open servers');
  assert.equal(siteRole({...member,principal:{userId:'u1',role:'admin'}},{team:true}),'管理员');
});

test('the menu only offers joint sign-out for a linked login on the central site',()=>{
  assert.deepEqual(signOutText({portal:'https://portal.example'}),{label:'退出 STARGATE',scope:'只退出 STARGATE，其他网站已有的登录不受影响。'});
  const linked={portal:'https://portal.example',together:true};
  assert.deepEqual(signOutText(linked),{label:'退出登录',scope:'主站、STARGATE 和 Mission 会一起退出。其他设备、命令行和正在跑的任务不受影响。'});
  assert.equal(signOutText({...linked,together:'true'}).label,'退出 STARGATE');
  assert.equal(signOutText({...linked,team:true}).label,'退出团队站');
  assert.equal(signOutText({...linked,operator:true}).label,'结束代管并返回');
  assert.deepEqual(signOutText({}),{label:'退出 STARGATE',scope:'只退出这个网站。'});
  assert.deepEqual(signOutText({team:true}),{label:'退出团队站',scope:'只退出当前团队站。'});
  assert.deepEqual(signOutText({team:true,operator:true}),{label:'结束代管并返回',scope:'只结束代管，STARGATE 仍然登录着。'});
});
