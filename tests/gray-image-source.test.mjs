// gray and the portal image pull official images from ECR Public's copy of the Docker official
// library, not from Docker Hub: Docker Hub limits anonymous pulls per IP, and the shared CI egress
// keeps hitting 429 before any test runs. A bare name like `python:3.13` would mean Docker Hub.
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {resolve} from 'node:path';

const root=resolve(import.meta.dirname,'..'),mirror='public.ecr.aws/docker/library/';
const read=path=>readFile(resolve(root,path),'utf8');

test('every base image and pulled image names the ECR Public mirror',async()=>{
  const files=['deploy/Dockerfile',...(await readdir(resolve(root,'deploy/gray-local'))).filter(name=>name.endsWith('.Dockerfile')).map(name=>'deploy/gray-local/'+name)];
  for(const file of files){
    const images=[...(await read(file)).matchAll(/^FROM\s+(\S+)/gm)].map(match=>match[1]);
    assert.ok(images.length,file);
    for(const image of images)assert.ok(image.startsWith(mirror),`${file}: ${image}`);
  }
  const run=await read('scripts/gray-local/run.sh'),pulls=[...run.matchAll(/^registry_source=(\S+)/gm)].map(match=>match[1]);
  assert.deepEqual(pulls,[mirror+'registry:2']);
  assert.doesNotMatch(run,/docker pull (?!"\$registry_source")/);
});
