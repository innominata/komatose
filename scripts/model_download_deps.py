"""Bootstrap Hub downloads without installing packages into system Python."""
import importlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
HUB_REQUIREMENT = 'huggingface-hub==0.36.2'
HF_HOSTS = {'huggingface.co', 'www.huggingface.co'}


def _env_file_value(name):
    """A KEY=VALUE from the project's .env, for scripts run outside the app."""
    try:
        lines = (ROOT / '.env').read_text().splitlines()
    except OSError:
        return ''
    for line in lines:
        line = line.strip()
        if line.startswith('export '):
            line = line[7:].lstrip()
        key, sep, value = line.partition('=')
        if sep and key.strip() == name:
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
                value = value[1:-1]
            return value.strip()
    return ''


def hf_token():
    """The Hugging Face access token: HF_KEY, else HF_TOKEN, from the environment or .env."""
    for name in ('HF_KEY', 'HF_TOKEN'):
        value = (os.environ.get(name) or '').strip() or _env_file_value(name)
        if value:
            return value
    return ''


def use_hf_token():
    """Expose the token as HF_TOKEN, which huggingface_hub reads for every download."""
    token = hf_token()
    if token:
        os.environ['HF_TOKEN'] = token
    return token


class _DropAuthOnHostChange(urllib.request.HTTPRedirectHandler):
    """Hugging Face redirects file downloads to its CDN: the token stays on huggingface.co."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None and urllib.parse.urlsplit(newurl).hostname not in HF_HOSTS:
            new.remove_header('Authorization')
        return new


_opener = urllib.request.build_opener(_DropAuthOnHostChange)


def hf_urlopen(url, headers=None, timeout=120):
    """urlopen that sends the Hugging Face token to huggingface.co only."""
    request = urllib.request.Request(url, headers=dict(headers or {}))
    token = hf_token()
    if token and urllib.parse.urlsplit(url).hostname in HF_HOSTS:
        request.add_header('Authorization', f'Bearer {token}')
    return _opener.open(request, timeout=timeout)


use_hf_token()


def require_hub():
    try:
        return importlib.import_module('huggingface_hub')
    except ModuleNotFoundError as exc:
        if exc.name != 'huggingface_hub':
            raise
    python = Path(sys.executable)
    uv = shutil.which('uv')
    if sys.prefix == sys.base_prefix:
        # Download-only commands can also run before any inference environment exists.
        environment = ROOT / 'data/python-envs/model-downloads'
        python = environment / 'bin/python'
        if not python.is_file():
            command = ([uv, 'venv', '--python', sys.executable, str(environment)] if uv else
                       [sys.executable, '-m', 'venv', str(environment)])
            subprocess.run(command, check=True)
    print(f'Installing {HUB_REQUIREMENT} for model downloads', flush=True)
    if uv:
        command = [uv, 'pip', 'install', '--python', str(python), HUB_REQUIREMENT]
    else:
        subprocess.run([str(python), '-m', 'ensurepip', '--upgrade'], check=True)
        command = [str(python), '-m', 'pip', 'install', '--disable-pip-version-check', HUB_REQUIREMENT]
    subprocess.run(command, check=True, cwd=ROOT)
    if sys.prefix == sys.base_prefix:
        os.execv(str(python), [str(python), *sys.orig_argv[1:]])
    importlib.invalidate_caches()
    return importlib.import_module('huggingface_hub')
