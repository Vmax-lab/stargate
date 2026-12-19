"""Task output deletion uses the existing shared seven-day trash."""
import importlib.util
from pathlib import Path


def process(node,args):
    s=importlib.util.spec_from_file_location('outputs_trash',Path(__file__).with_name('project-purge.py'))
    purge=importlib.util.module_from_spec(s);s.loader.exec_module(purge)
    trash=purge.Trash(node.CONFIG)
    relative=trash.d.relative(args.get('path',''),empty=True)
    row=trash.retry_output(args['key'],args['jobId'],relative)
    if row is None:
        root=node.projects().store.workspace_output('','',jobid=args['jobId'],create=False)
        row=trash.delete(root/relative,args['key'],'output',args.get('actor',{'userId':args['userId']}),
            jobId=args['jobId'],path=relative,originalPathDisplay='/outputs/'+relative)
    return {**row,'complete':True,'freedBytes':0}
