import {readFile} from 'node:fs/promises';

// Operator-controlled origins only. Never turn a user URL, wildcard, HTTP
// address or an entire LAN range into browser connect-src permissions.
export function directUploadConnectSources(raw='[]'){
  let values;
  try{values=typeof raw==='string'?JSON.parse(raw):raw;}catch{throw Error('GPUQ_DIRECT_UPLOAD_ORIGINS must be a JSON array of HTTPS origins');}
  if(!Array.isArray(values)||values.length>32)throw Error('Invalid direct upload origin list');
  return [...new Set(values.map(value=>{
    if(typeof value!=='string'||/[\s*'";\\]/.test(value))throw Error('Invalid direct upload origin');
    let url;try{url=new URL(value);}catch{throw Error('Invalid direct upload origin');}
    if(url.protocol!=='https:'||!url.hostname||url.username||url.password||url.pathname!=='/'||url.search||url.hash||value!==url.origin)throw Error('Direct upload entries must be exact HTTPS origins');
    return url.origin;
  }))].join(' ');
}

// The main portal carries its environment across releases. An optional file on
// the persistent data volume can extend it without changing the release image.
export async function homeUploadConnectSources(raw,file){
  const current=directUploadConnectSources(raw);
  let extra;
  try{extra=await readFile(file,'utf8');}
  catch(error){
    if(error.code==='ENOENT')return current;
    throw Error('Cannot read direct-upload-origins.json');
  }
  try{
    const merged=new Set([current,directUploadConnectSources(extra)].flatMap(list=>list?list.split(' '):[]));
    return directUploadConnectSources([...merged]);
  }catch{
    throw Error('Check direct-upload-origins.json and GPUQ_DIRECT_UPLOAD_ORIGINS for at most 32 distinct exact HTTPS origins');
  }
}
