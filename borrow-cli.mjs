// Borrowing is explicit: our administrators reach another team's idle cards only
// through `gpuctl borrow`, which marks the request; the Portal and the node
// refuse unmarked work there, and the scheduler keeps it at the lowest terms.
export const borrowHelp=`gpuctl borrow （列出其他团队的服务器和空闲卡）
gpuctl borrow run [SERVER|auto] -g N [run 的其他选项] -- 命令（仅 CPU 用 -g 0 或 --cpu-only，半张卡用 -g 1 --slice）
gpuctl borrow run SERVER -g 1 --interactive
gpuctl borrow ssh SERVER （不占显卡的终端）
借用只限平台管理员。任务固定按“空闲”运行：对方要用卡时立即让出，自动重新排队并通知提交人；
借用的任务之间可以共用一张卡，不会和对方的任务共用；GPU 终端（--interactive）被收卡时不断开，只停用卡的程序，卡空出来后自动接回；GPU 终端只用整卡，不用半张卡。`;
export const BORROW_ACTIONS=['run','ssh','shell'];

// gpuctl borrow run|ssh|shell ... works as run|ssh|shell with the borrow mark.
export function borrowCommand(positionals,options,fail){
  if(positionals[0]!=='borrow')return false;
  if(['priority','rank','yield'].some(key=>options[key]!==undefined))fail('借用固定按“空闲”运行，不能指定 --priority、--rank 或 --yield。');
  if(positionals.length===1||positionals[1]==='list'&&positionals.length===2){positionals.splice(1);return false;}
  if(!BORROW_ACTIONS.includes(positionals[1]))fail('Usage: gpuctl borrow [list] | borrow run [SERVER|auto] -g N -- 命令 | borrow ssh SERVER');
  positionals.shift();
  if(positionals.length===1){
    if(positionals[0]!=='run')fail('请指定其他团队的服务器：gpuctl borrow ssh SERVER（gpuctl borrow 列出可借用的服务器）');
    positionals.push('auto');
  }
  return true;
}

export function borrowTargets(state){
  const hosts=new Map((state.gpuq?.hosts||[]).map(host=>[host.id,host]));
  return (state.machines||[]).filter(machine=>machine.borrowed===true).map(machine=>{
    const host=hosts.get(machine.id),known=state.gpuq?.stale===false&&host?.reachable===true&&host.gpuq?.connected===true;
    const idle=known&&Array.isArray(host.gpuq.schedulableIndices)?host.gpuq.schedulableIndices.filter(Number.isSafeInteger):null;
    const slices=known&&Array.isArray(host.gpuq.migSlices)?host.gpuq.migSlices.filter(slice=>slice?.state==='free').length:0;
    return {machine:machine.id,model:machine.model||null,cards:machine.cards,idle,...(slices?{idleSlices:slices}:{})};
  });
}

export function formatBorrowTargets(rows){
  if(!rows.length)return '没有可以借用的其他团队服务器（借用只限平台管理员）。';
  return rows.map(row=>`${row.machine}  ${row.model||''} × ${row.cards}  ${row.idle===null?'空闲情况未知':row.idle.length?`空闲 ${row.idle.length} 张（GPU ${row.idle.join(', ')}）`:'暂无空闲卡'}${row.idleSlices?`，另有空闲半卡 ${row.idleSlices} 个（--slice）`:''}`).join('\n')+
    '\n\n提交：gpuctl borrow run SERVER -g N -- 命令（或 auto 自动选空闲的）';
}
