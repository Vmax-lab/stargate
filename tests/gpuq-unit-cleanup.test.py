"""Cleaning up a finished job's systemd unit."""
import subprocess,sys,tempfile,unittest
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'gpuq'))
from gpuq.backends import UnitNotReadyError,UserSystemdBackend

UNIT='gpuq-test.service'


def show(active,sub,pid='0',group=''):
    props={'Id':UNIT,'Description':'job','InvocationID':'b'*32,'MainPID':pid,'ExecMainStatus':'0','LoadState':'loaded',
           'ActiveState':active,'SubState':sub,'Result':'success','ExecMainCode':'exited','ControlGroup':group}
    return ''.join(k+'='+v+'\n' for k,v in props.items())


class UnitCleanup(unittest.TestCase):
    def backend(self,*after):
        replies=[show('inactive','dead'),*after];calls=[]
        def run(command,**kw):
            calls.append(command[2:4]);text=replies.pop(0) if command[2]=='show' else ''
            return subprocess.CompletedProcess(command,0,text,'')
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        return UserSystemdBackend(runner=run,cgroup_root=self.temp.name),calls

    def test_a_stopped_unit_that_systemd_keeps_loaded_counts_as_cleaned(self):
        backend,calls=self.backend(show('inactive','dead'))
        self.assertEqual(backend.cleanup(unit_name=UNIT).active_state,'inactive')
        self.assertIn(['stop','--'],calls)

    def test_a_unit_still_running_after_cleanup_is_not_cleaned(self):
        backend,_=self.backend(show('active','running','42','/user.slice/'+UNIT))
        with self.assertRaises(UnitNotReadyError):backend.cleanup(unit_name=UNIT)


if __name__=='__main__':unittest.main()
