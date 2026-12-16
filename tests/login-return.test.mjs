// Where signing in returns to, and which addresses open a task. Only an in-app hash is ever followed.
import test from 'node:test';
import assert from 'node:assert/strict';
import {returnRoute as serverReturn} from '../accounts/oidc.mjs';
import {returnRoute,jobForRoute,pageForRoute} from '../dist/navigation.js';

test('sign-in returns only to a page of this site',()=>{
  for(const value of ['#jobs','#jobs/7c4ada62-ebcc-4bc3-87c6-e6495e632870','#datasets/transfers','#admin/members']){
    assert.equal(returnRoute(value),value);assert.equal(serverReturn(value),value);
  }
  for(const value of [null,undefined,'','#','jobs','/#jobs','https://elsewhere.example/','//elsewhere.example','#jobs?x=1','#jobs/<b>','#'+'a'.repeat(200),'#jobs\nLocation: x']){
    assert.equal(returnRoute(value),null,String(value));assert.equal(serverReturn(value),'',String(value));
  }
});

test('#jobs/<id> opens the tasks page with that task',()=>{
  assert.equal(jobForRoute('#jobs/7c4ada62-ebcc-4bc3-87c6-e6495e632870'),'7c4ada62-ebcc-4bc3-87c6-e6495e632870');
  assert.equal(jobForRoute('jobs/abc'),'abc');
  assert.equal(pageForRoute('#jobs/abc'),'jobs');
  for(const value of ['#jobs','#jobs/','#jobs/-x','#jobs/a/b','#jobs/'+'a'.repeat(65),'#datasets/abc'])assert.equal(jobForRoute(value),null,value);
  assert.equal(pageForRoute('#jobs'),'jobs');assert.equal(pageForRoute('#jobs/a/b'),null);
});
