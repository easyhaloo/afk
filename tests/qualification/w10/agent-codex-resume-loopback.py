import argparse
import json
import os
import shutil
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path


class Responses(BaseHTTPRequestHandler):
    requests = []

    def log_message(self, *_args):
        pass

    def do_POST(self):
        if self.path != '/v1/responses':
            self.send_error(404)
            return
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        prompt = json.dumps(body.get('input', []))
        if "for the previous session's checkpoint before continuing" in prompt:
            phase = 'continuation'
            text = '<goal_complete>{"type":"goal_complete","kind":"task","summary":"done"}</goal_complete>'
        elif 'Read input.json.' in prompt or 'Synthetic handoff' in prompt:
            phase, text = 'implementation', 'Synthetic handoff'
        else:
            phase, text = 'readiness', 'ready'
        Responses.requests.append(phase)
        tokens = 17 if phase == 'continuation' else 12
        usage = dict(input_tokens=tokens - 2, output_tokens=2, total_tokens=tokens)
        response = dict(id=f'resp_{len(Responses.requests)}')
        events = [dict(type='response.created', response=response),
                  dict(type='response.output_item.done', item=dict(type='message', id='fixture', role='assistant',
                       content=[dict(type='output_text', text=text)])),
                  dict(type='response.completed', response={**response, 'usage': usage})]
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for event in events:
            self.wfile.write(('data: ' + json.dumps(event) + '\n\n').encode())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('receipt', type=Path)
    receipt = parser.parse_args().receipt.resolve()
    if receipt.exists():
        raise SystemExit('Choose a fresh receipt filename')
    driver = Path(__file__).with_name('agent-codex.mjs').resolve()
    with tempfile.TemporaryDirectory() as temporary, ThreadingHTTPServer(('127.0.0.1', 0), Responses) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        root = Path(temporary).resolve()
        workspace, codex_home = root / 'work', root / '.codex'
        workspace.mkdir()
        codex_home.mkdir()
        (codex_home / 'config.toml').write_text(f'model="gpt-5.1"\nmodel_provider="fixture"\n'
            f'[model_providers.fixture]\nname="Fixture"\nbase_url="http://127.0.0.1:{server.server_port}/v1"\nwire_api="responses"\n')
        env = dict(PATH=os.environ['PATH'], HOME=str(root), CODEX_HOME=str(codex_home), AFK_EVENT_STORE_DIR=str(root / 'events'), SHELL='/bin/sh')
        version = subprocess.check_output(['codex', '--version'], env=env, text=True).strip()
        result = subprocess.run([shutil.which('node'), str(driver), str(driver.parents[3]), str(root), str(receipt),
                                 'resume-loopback', version], cwd=workspace, env=env, timeout=120)
        if not result.returncode and set(Responses.requests) != {'readiness', 'implementation', 'continuation'}:
            raise SystemExit(f'Missing readiness or work requests: {Responses.requests}')
        raise SystemExit(result.returncode)


if __name__ == '__main__':
    main()
