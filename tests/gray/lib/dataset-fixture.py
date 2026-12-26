"""仅供没有校园直传入口的本地灰度节点导入样本、核对字节。"""
import json
import runpy
import sys
from pathlib import Path


def process(node, config, request):
    if config['machine'] != 'gray-node-1':
        raise ValueError('只接受本地灰度节点')
    direct = config.get('directUpload') is not None
    action = request['action']
    if action == 'probe':
        return direct
    if direct:
        raise ValueError('已配置校园直传，请通过直传读写数据集')

    dataset = request['dataset']
    if action == 'get':
        files = runpy.run_path(str(node / 'dataset-files.py'))
        return files['process'](config, 'files.get', request)

    # 与节点导入共用上传记录、原子提交、上传人和配额打标。
    uploads = runpy.run_path(str(node / 'data-uploads.py'))['Uploads'](config, request['userId'])
    if action == 'chunk':
        status = uploads.process('status', request)
        if status['dataset'] != dataset or status['path'] != request['path']:
            raise ValueError('上传编号与灰度数据集文件不符')
        return uploads.process('chunk', request)
    if action == 'images':
        for image in request['images']:
            key = image['key']
            uploads.process('begin', dict(key=key, dataset=dataset, path=image['path'], totalSize=image['size']))
            uploads.process('chunk', dict(key=key, offset=0, data=image['data']))
            result = uploads.process('finish', dict(key=key))
            if result['state'] != 'COMPLETE' or result['offset'] != image['size']:
                raise ValueError('图片导入未完成')
        return len(request['images'])
    raise ValueError('未知灰度样本操作')


if __name__ == '__main__':
    node = Path('/data1/stargate/releases/current/node')
    profile = runpy.run_path(str(node / 'runtime-profile.py'))
    config = json.loads(profile['read_private'](profile['config_path'](selected='7IM')))
    print(json.dumps(process(node, config, json.load(sys.stdin))))
