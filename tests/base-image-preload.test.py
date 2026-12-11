"""A node's local copy of the base image is imported instead of downloaded."""
import importlib.util,tempfile,unittest
from pathlib import Path

spec=importlib.util.spec_from_file_location('personal_oci',Path(__file__).resolve().parents[1]/'node/personal-oci.py')
oci=importlib.util.module_from_spec(spec);spec.loader.exec_module(oci)
IMAGE='docker.io/library/python@sha256:'+'a'*64
LOCAL='localhost/stargate/python-base:a'


class Preload(unittest.TestCase):
    def engine(self,archive,present=False,load_works=True,loaded_matches=True):
        engine=oci.PersonalOCI.__new__(oci.PersonalOCI)
        engine.policy={'baseImage':IMAGE,'baseImageLocal':LOCAL,**({'baseImageArchive':str(archive)} if archive else {})}
        self.calls=[];state={'present':present}
        def run(*args,timeout=30):
            self.calls.append(args[:2])
            if args[:2]==('image','exists'):
                if not state['present']:raise ValueError('missing')
                return ''
            if args[0]=='load':
                if not load_works:raise ValueError('bad archive')
                state['present']=loaded_matches;return ''
            raise AssertionError(args)
        engine.run=run
        return engine

    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.archive=Path(self.temp.name)/'base.oci.tar';self.archive.write_bytes(b'x')

    def tearDown(self):self.temp.cleanup()

    def test_missing_image_is_loaded_from_the_local_archive(self):
        self.assertEqual(self.engine(self.archive).preload_base_image(IMAGE),LOCAL)
        self.assertEqual(self.calls,[('image','exists'),('load','-i'),('image','exists')])

    def test_image_already_in_the_store_is_not_loaded_again(self):
        self.assertEqual(self.engine(self.archive,present=True).preload_base_image(IMAGE),LOCAL)
        self.assertEqual(self.calls,[('image','exists')])

    def test_problems_fall_back_to_the_normal_pull(self):
        cases={'no archive configured':self.engine(None),
               'archive file missing':self.engine(Path(self.temp.name)/'absent.tar'),
               'archive cannot be loaded':self.engine(self.archive,load_works=False),
               'archive holds another image':self.engine(self.archive,loaded_matches=False)}
        for name,engine in cases.items():
            with self.subTest(name):self.assertIsNone(engine.preload_base_image(IMAGE))

    def test_no_local_name_configured_means_no_import(self):
        engine=self.engine(self.archive);del engine.policy['baseImageLocal']
        self.assertIsNone(engine.preload_base_image(IMAGE));self.assertEqual(self.calls,[])

    def test_only_the_configured_base_image_is_preloaded(self):
        engine=self.engine(self.archive)
        self.assertIsNone(engine.preload_base_image('docker.io/library/ubuntu@sha256:'+'b'*64))
        self.assertEqual(self.calls,[])


if __name__=='__main__':unittest.main()
