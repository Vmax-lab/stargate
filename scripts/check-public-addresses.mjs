import {isUtf8} from 'node:buffer';
import {readdir,readFile} from 'node:fs/promises';
import {isIPv4} from 'node:net';
import {join,relative,sep} from 'node:path';

const ipv4=/(?<![\w.])(?:\d{1,3}\.){3}\d{1,3}(?!\w|\.\d)/g;
const domain=/(?<![\w.-])(?:[a-z0-9][a-z0-9-]*\.)+[a-z][a-z0-9-]*(?![\w-]|\.[a-z0-9-])/gi;
const numberedMachine=String.raw`[a-z][a-z_-][a-z0-9_-]*\d[a-z0-9_-]*`;
const machineEndpoint=new RegExp(String.raw`(?<![\w.-])(${numberedMachine}(?:\.[a-z0-9-]+)*):[1-9]\d{0,4}(?!\d)`,'gi');
const machineField=/\b(?:machines?|machineId|node(?:Id)?|host(?:name)?|address)["']?\s*[:=]\s*\[?\s*["']([a-z][a-z0-9_-]*(?:\.[a-z0-9-]+)*)["']/i;
const hostConfig=/^\s*(?:HostName\s+|(?:host(?:name)?|address|machine|node)\s*:\s*)([a-z0-9_-]+(?:\.[a-z0-9-]+)*)\s*(?:#.*)?$/i;
const portField=/\b(?:port|sshPort)["']?(?:\s*[:=]\s*|\s+)["']?[1-9]\d{0,4}(?!\d)/i;
const document=/\.(?:md|markdown|rst|adoc|txt)$/i;
const sourceString=/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g;

// A04 A01 is the member-facing registration link. It is allowed only in the guide.
const siteDomain='j4rv1s.xyz',publicEntry=`www.${siteDomain}`,userGuide='docs/USER_GUIDE.md';
// The isolated gray Docker project owns this subnet. Only its test runner may refer to it.
const grayFixture=/^tests\/(?:gray\/|gray-runner\.test\.js$)/;
const fixtureAddresses=new Map([
  // Tests for the shared address range and for RFC 1918 LAN selection use synthetic peers.
  ['tests/campus-node-lan.test.js',new Set(['100.64.0.1','192.168.50.7'])],
  ['tests/network-doctor.test.js',new Set(['192.168.50.7'])],
]);

const exampleDomain=name=>/(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i.test(name);
const privateDomain=name=>/(?:^|\.)(?:internal|lan|local|corp|intranet|private|tailnet|home|ts\.net|home\.arpa)$/i.test(name);
function allowedAddress(address,file){
  // Wildcard binds, loopback and the three RFC 5737 documentation ranges.
  return address==='0.0.0.0'||/^(?:127\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(address)
    ||(grayFixture.test(file)&&address.startsWith('172.30.77.'))||fixtureAddresses.get(file)?.has(address);
}

function hostLiteral(line,index,file){
  const before=line.slice(0,index);
  // Distinguish a domain in prose, a URL or a config literal from a source expression such as obj.local.
  return document.test(file)||/^[\t ]*(?:#|\/\/|\*)/.test(line)||/["'`/@]$/.test(before)
    ||/(?:host(?:name)?|domain|address|endpoint|origin|url)\s*[:= ]\s*$/i.test(before)
    ||[...line.matchAll(sourceString)].some(match=>match.index<index&&index<match.index+match[0].length);
}

export function findPublicAddressIssues(text,file){
  const issues=[],lines=text.split(/\r?\n/);
  for(const [index,line] of lines.entries()){
    const add=category=>issues.push({file,line:index+1,category});
    if([...line.matchAll(ipv4)].some(([address])=>isIPv4(address)&&!allowedAddress(address,file)))add('非保留 IPv4');
    if([...line.matchAll(domain)].some(match=>{
      const name=match[0].toLowerCase();
      if(name===siteDomain||name.endsWith('.'+siteDomain))return name!==publicEntry||file!==userGuide;
      return !exampleDomain(name)&&privateDomain(name)&&hostLiteral(line,match.index,file);
    }))add('内部域名或未批准的站点域名');
    const namedField=machineField.exec(line)||hostConfig.exec(line);
    if([...line.matchAll(machineEndpoint)].some(([,host])=>!exampleDomain(host))
      ||(namedField&&!exampleDomain(namedField[1])&&(portField.test(line)||portField.test(lines[index+1]||''))))add('机器名与端口配对');
  }
  return issues;
}

export async function scanPublicAddresses(root){
  async function* files(directory,rootLevel=false){
    for(const entry of await readdir(directory,{withFileTypes:true})){
      const path=join(directory,entry.name);
      if(entry.isDirectory()&&(!rootLevel||['dist','docs','tests'].includes(entry.name)))yield* files(path);
      if(entry.isFile()&&(!rootLevel||document.test(entry.name)||/^(?:LICENSE|NOTICE)$/.test(entry.name)))yield path;
    }
  }
  const issues=[];
  for await(const path of files(root,true)){
    const contents=await readFile(path);
    if(!contents.includes(0)&&isUtf8(contents))issues.push(...findPublicAddressIssues(contents.toString(),relative(root,path).split(sep).join('/')));
  }
  return issues;
}
