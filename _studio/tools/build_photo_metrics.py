"""将 Rust 照片统计扩展安装到当前项目的 services 目录。"""

import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory


def main():
    studio = Path(__file__).resolve().parents[1]
    crate = studio / 'native' / 'photo_metrics'
    target = crate / 'target'
    env = {**os.environ, 'PYO3_PYTHON': sys.executable, 'PYO3_BUILD_EXTENSION_MODULE': '1'}
    subprocess.run(['cargo', 'build', '--locked', '--release', '--target-dir', str(target)],
                   cwd=crate, env=env, check=True)

    if sys.platform == 'win32':
        source, filename = '_photo_metrics.dll', '_photo_metrics.pyd'
    else:
        source = 'lib_photo_metrics.dylib' if sys.platform == 'darwin' else 'lib_photo_metrics.so'
        filename = '_photo_metrics.abi3.so'
    destination = studio / 'services' / filename
    with TemporaryDirectory(dir=destination.parent) as directory:
        staged = Path(directory) / filename
        shutil.copyfile(target / 'release' / source, staged)
        staged.replace(destination)
    print(destination)


if __name__ == '__main__':
    main()
