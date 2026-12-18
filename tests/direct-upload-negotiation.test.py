"""New nodes opt into larger bodies only for explicit negotiation requests."""
import base64,hashlib,importlib.util,ssl,subprocess,tempfile,unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
s=importlib.util.spec_from_file_location('direct_fixture',Path(__file__).with_name('node-friction.test.py'))
f=importlib.util.module_from_spec(s);s.loader.exec_module(f)

class ChunkNegotiation(unittest.TestCase):
    def setUp(self):
        with patch.object(tempfile,'tempdir',str(Path(tempfile.gettempdir()).resolve())):f.DirectoryContract.setUp(self)
        cert=self.base/'cert';key=self.base/'key'
        subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=localhost','-keyout',str(key),'-out',str(cert)],check=True,capture_output=True)
        self.config['directUpload']={'certificate':str(cert),'endpoint':'https://campus.example'}
        self.direct=f.module('direct-upload').DirectUploads(SimpleNamespace(CONFIG=self.config))

    def test_same_upload_key_negotiates_16mib_and_old_client_still_gets_1mib(self):
        key=f.DirectoryContract.key(self);request={'action':'put','uploadId':key,'dataset':'shared','path':'file.bin','totalSize':32*1024**2,'userId':'alice'}
        old=self.direct.issue(request);self.assertEqual(old['chunkBytes'],1024**2);self.assertEqual(old['maxChunkBytes'],1024**2)
        self.assertNotIn('uploadWindow',old)
        large=self.direct.issue({**request,'maxChunkBytes':16*1024**2,'uploadWindow':999})
        self.assertEqual(large['uploadWindow'],2)
        self.assertEqual(large['grantId'],key);self.assertEqual(large['ticket'],old['ticket'])
        self.assertEqual(large['chunkBytes'],16*1024**2);self.assertEqual(large['maxChunkBytes'],16*1024**2)
        self.assertEqual(self.direct.s.read_json(self.direct.folder/(key+'.json'))['chunkBytes'],1024**2)
        resumed=self.direct.issue(request);self.assertEqual(resumed['chunkBytes'],1024**2)
        self.assertEqual(self.direct.s.read_json(self.direct.folder/(key+'.json'))['chunkBytes'],1024**2)

    def test_a_server_without_a_file_lane_says_so(self):
        self.config['directUpload']=None
        with self.assertRaisesRegex(ValueError,'还没开直连文件通道'):
            f.module('direct-upload').DirectUploads(SimpleNamespace(CONFIG=self.config)).issue({'action':'get','dataset':'shared','path':'a','userId':'alice'})

    def test_a_team_runs_its_own_file_lane_and_nothing_else_new(self):
        service=f.module('core-service');runtime=SimpleNamespace(activate=lambda name:None,check_directories=lambda name:None,TEAM=f.module('runtime-profile').TEAM)
        node=SimpleNamespace(platform_root_check=lambda:None,storage_collect=lambda:'collected');lane=SimpleNamespace(serve=lambda node:'serving')
        with patch.object(service,'load',side_effect=lambda name,file:{'runtime-profile.py':runtime,'node-executor.py':node,'direct-upload.py':lane}[file]):
            self.assertEqual(service.main(['core-service.py','--profile','team-vision','--direct-upload-daemon']),'serving')
            self.assertEqual(service.main(['core-service.py','--profile','team-vision','--storage-collect']),'collected')
            for argv in (['team-vision','--transfer-peer-daemon'],['team-vision','--container-usage-refresh'],['7IM','--direct-upload-daemon']):
                with self.assertRaises(ValueError):service.main(['core-service.py','--profile',*argv])

    def test_download_stores_the_negotiated_bound_and_default_stays_small(self):
        root=self.direct.d.dataset_root(self.config,'shared',create=True)
        (root/'file.bin').write_bytes(b'content')
        request={'action':'get','dataset':'shared','path':'file.bin','userId':'alice'}
        for chunk in (1024**2,16*1024**2):
            grant=self.direct.issue({**request,**({'maxChunkBytes':chunk} if chunk>1024**2 else {})})
            self.assertEqual(grant['chunkBytes'],chunk);self.assertEqual(grant['maxChunkBytes'],chunk)
            self.assertEqual(self.direct.s.read_json(self.direct.folder/(grant['grantId']+'.json'))['chunkBytes'],chunk)

    def test_fullchain_fingerprint_uses_only_leaf_certificate(self):
        cert_path=Path(self.config['directUpload']['certificate'])
        root=self.direct.d.dataset_root(self.config,'shared',create=True)
        (root/'file.bin').write_bytes(b'content')
        request={'action':'get','dataset':'shared','path':'file.bin','userId':'alice'}
        intermediate=b'I'*901
        intermediate_pem=ssl.DER_cert_to_PEM_cert(intermediate)

        # Synthetic PEM fullchains covering leaf DER lengths 0, 1, 2 mod 3 (including CRLF, BOM, and leading text).
        for size in (900,901,902):
            with self.subTest(synthetic_size=size):
                leaf=bytes((i*31+size)%256 for i in range(size))
                leaf_pem=ssl.DER_cert_to_PEM_cert(leaf)
                self.assertEqual('=' in leaf_pem,size%3!=0)
                chain='\ufeff# comment\n-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----\n'+leaf_pem+'\n'+intermediate_pem
                if size==900:
                    chain=chain.replace('\n','\r\n')
                    # Without stripping after the first END marker, stdlib either returns wrong DER or raises binascii.Error.
                    self.assertNotEqual(ssl.PEM_cert_to_DER_cert(leaf_pem+intermediate_pem),leaf)
                    with self.assertRaises(ValueError):
                        ssl.PEM_cert_to_DER_cert(leaf_pem+ssl.DER_cert_to_PEM_cert(b'I'*900))
                cert_path.write_text(chain,encoding='utf-8')
                grant=self.direct.issue(request)
                self.assertEqual(grant['certificateSha256'],hashlib.sha256(leaf).hexdigest())

        # Real self-signed X.509 certificates for both len(der) % 3 == 0 and != 0, followed by an issuer cert.
        ca_cert=self.base/'ca.pem';ca_key=self.base/'ca.key'
        subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=Test-CA','-keyout',str(ca_key),'-out',str(ca_cert)],check=True,capture_output=True)
        ca_pem=ca_cert.read_text(encoding='utf-8')
        seen={}
        for length in range(1,20):
            if True in seen and False in seen:break
            tmp_cert=self.base/f'leaf-{length}.pem';tmp_key=self.base/f'leaf-{length}.key'
            subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN='+'a'*length,'-keyout',str(tmp_key),'-out',str(tmp_cert)],check=True,capture_output=True)
            pem=tmp_cert.read_text(encoding='utf-8')
            der=ssl.PEM_cert_to_DER_cert(pem)
            seen.setdefault(len(der)%3==0,(pem,der))
        self.assertEqual(set(seen),{True,False})
        for mod0,(leaf_pem,leaf_der) in seen.items():
            with self.subTest(real_x509_mod3_zero=mod0):
                cert_path.write_text(leaf_pem+ca_pem,encoding='utf-8')
                grant=self.direct.issue(request)
                self.assertEqual(grant['certificateSha256'],hashlib.sha256(leaf_der).hexdigest())

    def test_invalid_certificate_pem_gives_clear_chinese_error(self):
        direct_mod=f.module('direct-upload')
        valid_body=base64.encodebytes(b'abc').decode('ascii').strip()
        for label,raw in (
            ('empty',''),
            ('plain','not a certificate'),
            ('missing_end',f'-----BEGIN CERTIFICATE-----\n{valid_body}\n'),
            ('reversed',f'-----END CERTIFICATE-----\n{valid_body}\n-----BEGIN CERTIFICATE-----\n'),
            ('wrong_type',f'-----BEGIN CERTIFICATE REQUEST-----\n{valid_body}\n-----END CERTIFICATE REQUEST-----\n'),
            ('unclosed_before_valid',f'-----BEGIN CERTIFICATE-----\n{valid_body}\n-----BEGIN CERTIFICATE-----\n{valid_body}\n-----END CERTIFICATE-----\n'),
            ('empty_body','-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n'),
            ('blank_body','-----BEGIN CERTIFICATE-----\n   \n-----END CERTIFICATE-----\n'),
            ('bad_chars','-----BEGIN CERTIFICATE-----\nnot!valid!base64\n-----END CERTIFICATE-----\n'),
            ('bad_padding','-----BEGIN CERTIFICATE-----\nYWJ\n-----END CERTIFICATE-----\n'),
        ):
            with self.subTest(label=label),self.assertRaisesRegex(ValueError,'证书'):
                direct_mod.leaf_certificate_der(raw)

        cert_path=Path(self.config['directUpload']['certificate'])
        cert_path.write_bytes(b'\xff\xfe\xfd')
        root=self.direct.d.dataset_root(self.config,'shared',create=True)
        (root/'file.bin').write_bytes(b'content')
        with self.assertRaisesRegex(ValueError,'PEM'):
            self.direct.issue({'action':'get','dataset':'shared','path':'file.bin','userId':'alice'})

if __name__=='__main__':unittest.main()
