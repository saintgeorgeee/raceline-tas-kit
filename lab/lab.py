"""Local browser interface for the native Raceline optimizer."""
import argparse
import base64
from collections import deque
from functools import partial
import json
import math
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import secrets
import signal
import struct
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser

from litematic import map_text, scene_colors
from ricerca_guidata import Lap, SectorArchive, publish

HERE = Path(__file__).resolve().parent
ASSETS = {
    '/': ('index.html', 'text/html'),
    '/ibr-atlas.png': ('ibr-atlas.png', 'image/png'),
    '/ibr-atlas.json': ('ibr-atlas.json', 'application/json'),
    '/ibr-salmon.json': ('ibr-salmon.json', 'application/json'),
    '/spectate.mjs': ('spectate.mjs', 'text/javascript'),
    '/ui.mjs': ('ui.mjs', 'text/javascript'),
    '/physics.mjs': ('physics.mjs', 'text/javascript'),
    '/style.css': ('style.css', 'text/css'),
    '/corkscrew.map': ('corkscrew.map', 'text/plain'),
    '/corkscrew-scene.json': ('corkscrew-scene.json', 'application/json'),
    '/corkscrew.course': ('corkscrew-short.course', 'text/plain'),
    '/corkscrew.tas': ('corkscrew-short.tas', 'text/plain'),
    '/salmon.map': ('salmon.map', 'text/plain'),
    '/salmon.course': ('salmon_skip.course', 'text/plain'),
    '/record.tas': ('con_skip.tas', 'text/plain'),
}


class Lab:
    def __init__(self, temp):
        self.temp = Path(temp)
        windows = os.name == 'nt'
        self.engine = self.temp / ('raceline.exe' if windows else 'raceline')
        compiler = 'g++' if windows else 'c++'
        self.token = secrets.token_hex(16)
        self.lock = threading.Lock()
        self.job = None
        try:
            subprocess.run([compiler, '-std=c++17', '-O3', '-ffp-contract=off', str(HERE / 'search.cpp'),
                            '-o', str(self.engine)], check=True)
        except FileNotFoundError:
            if windows:
                raise SystemExit('Install the MSYS2 UCRT64 C++ compiler, then run Start Raceline Lab.cmd.')
            raise SystemExit('Compilatore c++ mancante. Su macOS esegui xcode-select --install.')

    def start(self, data, *, launch_raw=False):
        with self.lock:
            if self.job and self.job['status'] == 'running':
                raise ValueError('C’è già una ricerca in corso.')
            automatic = data.get('automatic') is True
            if automatic:
                data = dict(data, width=9500, chunk=5, horizon=4000, trials=220000, seed=42,
                            strategy='mix', deep=False, corkscrew=False,
                            assess_walls=False, clean_routes=False)
            rows = data['map'].splitlines()
            x, z, width, depth = map(int, rows[0].split())
            if not (abs(x) < 30_000_000 and abs(z) < 30_000_000 and
                    0 < width <= 1600 and 0 < depth <= 1600 and width * depth <= 1_500_000 and len(rows) == 2 * depth + 1):
                raise ValueError('Dimensioni della mappa non valide.')
            for layer, chars in [(rows[1:depth + 1], 'IBG.'), (rows[depth + 1:], '#.')]:
                if any(len(row) != width or set(row) - set(chars) for row in layer):
                    raise ValueError('Griglia non valida.')
            limits = {'width': (0, 20000), 'chunk': (1, 30), 'horizon': (1, 4000),
                      'trials': (0, 3000000), 'seed': (0, 4294967295)}
            for key, (minimum, maximum) in limits.items():
                if type(data[key]) is not int or not minimum <= data[key] <= maximum:
                    raise ValueError(f'Parametro fuori intervallo: {key}')
            course = data['course']
            if not isinstance(course, str) or len(course) > 8000:
                raise ValueError('Configurazione del tracciato non valida.')
            # Bound the native checkpoint allocation and require finite input numbers.
            config = course.split()
            count = int(config[17])
            options_count = len(config) - (18 + 3 * count)
            if count < 0 or count > 100 or options_count not in (0, 1, 2, 4, 5, 6):
                raise ValueError('Configurazione del tracciato non valida.')
            if not all(math.isfinite(float(value)) and abs(float(value)) < 100_000_000 for value in config):
                raise ValueError('Coordinate del tracciato non valide.')
            physics_options = options_count % 4
            if physics_options == 2 and float(config[-1]) != 1:
                raise ValueError('Profilo fisico Minecraft non valido.')
            if physics_options and float(config[-physics_options]) not in (0, 90, 180, 270):
                raise ValueError('Offset dello yaw Minecraft non valido.')
            if any(abs(float(value)) > 500 for value in config[3:6]):
                raise ValueError('Velocità iniziale fuori intervallo.')
            map_file, course_file, output = [self.temp / name for name in ('track.map', 'track.course', 'result')]
            map_file.write_text(data['map'])
            course_file.write_text(course)
            budget = data.get('budget_seconds', 240 if automatic else 0)
            if type(budget) is not int or not (60 if automatic else 0) <= budget <= 21600:
                raise ValueError('La durata della ricerca deve essere al massimo di 6 ore.')
            strategy = data.get('strategy', 'mix')
            if strategy not in ('mix', 'fresh', 'refine'):
                raise ValueError('Strategia di ricerca non valida.')
            if strategy == 'fresh' and not data['width']:
                raise ValueError('Per esplorare, la larghezza deve essere maggiore di zero.')
            if strategy == 'refine' and not data['trials']:
                raise ValueError('Per affinare, imposta almeno un tentativo.')
            incumbent = data.get('incumbent')
            source = None
            if incumbent:
                if not isinstance(incumbent, list) or len(incumbent) > 20000 or any(
                        type(action) is not int or not 0 <= action < 12 for action in incumbent):
                    raise ValueError('Replay iniziale non valido.')
                source = self.temp / 'input.tas'
                source.write_text(''.join(f'{action}\n' for action in incumbent))
            if budget and not (data['width'] or data['trials']):
                raise ValueError('Imposta una larghezza o un numero di tentativi maggiore di zero.')
            if (not data['width'] or strategy == 'refine') and source is None:
                raise ValueError('L’affinamento richiede un giro completo di riferimento.')
            checkpoint = self.temp / 'best.tas'
            checkpoint.unlink(missing_ok=True)
            (self.temp / 'probe.tas').unlink(missing_ok=True)
            job = {'status': 'running', 'log': deque(maxlen=10), 'process': None,
                   'reason': None, 'budget': budget, 'started': time.monotonic(), 'round': 0,
                   'launch_raw': launch_raw,
                   'strategy': strategy, 'automatic': automatic, 'corkscrew': data.get('corkscrew') is True,
                   'deep': data.get('deep') is True,
                   'assess_walls': data.get('assess_walls') is True,
                   'clean_routes': data.get('clean_routes') is True}
            args = [str(self.engine), str(map_file), str(course_file), str(output)]
            options = tuple(data[key] for key in limits)
            worker = threading.Thread(target=self.collect, args=(job, args, options, source,
                                      output, checkpoint), daemon=True)
            self.job = job
            self.worker = worker
            worker.start()

    def collect(self, job, command, options, source, output, checkpoint):
        budget, strategy = job['budget'], job['strategy']
        automatic = job['automatic']
        timer = threading.Timer(budget, self.stop, args=(job, 'budget')) if budget else None
        if timer:
            timer.daemon = True
            timer.start()
        partial = None
        error = None
        clean_source = self.temp / 'clean-route.tas'
        clean_best = None
        use_archive = strategy == 'mix' and options[0] and (budget or job['deep'])
        raw_search = bool(use_archive and source is None)
        last_progress = job['started']
        last_exploration = last_progress-90
        last_replay = None
        archive_dir = tempfile.TemporaryDirectory(prefix='sectors-', dir=self.temp) if use_archive else None
        archive = SectorArchive(Path(archive_dir.name)) if archive_dir else None
        alternate = self.temp / 'alternate-result'
        try:
            clean_source.unlink(missing_ok=True)
            while True:
                with self.lock:
                    if job['reason']:
                        break
                    job['round'] += 1
                    round_index = job['round'] - 1
                    width, chunk, horizon, trials, seed = options
                    if budget:
                        seed = (seed + round_index) % 2**32
                        chunk = max(1, min(30, chunk + (0, 1, -1, 2, -2)[round_index % 5]))
                    if strategy == 'refine' or (strategy == 'mix' and budget and not raw_search and not automatic and
                                                 round_index % 3 == 1 and source and trials):
                        width = 0
                    elif strategy == 'fresh':
                        trials = 0
                    elif strategy == 'mix' and budget and width and source:
                        # Give a new complete route a short chance to improve before comparing it with the PB.
                        trials = min(40_000, trials // 4)
                    tuning = ((.026, .50), (.019, .55), (.035, .43), (.023, .46), (.029, .57))
                    clearance, lookahead = tuning[round_index % len(tuning)]
                    env = dict(os.environ, PYTHONIOENCODING='utf-8')
                    env.update(RACE_BLEND='1', RACE_CLEARANCE=str(clearance),
                               RACE_LOOKAHEAD=str(lookahead), RACE_CHECKPOINT=str(checkpoint),
                               RACE_PROBE=str(self.temp / 'probe.tas'))
                    env.pop('RACE_TRACE', None)
                    env.pop('RACE_RETIME', None)
                    env.pop('RACE_SWEEP', None)
                    env.pop('RACE_SWEEP_FOCUS', None)
                    env.pop('RACE_SWEEP_REPORT', None)
                    for key in ('RACE_CLEAN', 'RACE_GLOBAL', 'RACE_ROUTE', 'RACE_ALLOW_SLOWER',
                                'RACE_TRACE_PROJECT', 'RACE_TRACE_FINISH', 'RACE_TRACE_PROGRESS',
                                'RACE_TRACE_SPATIAL', 'RACE_SHIFT_STEERING', 'RACE_JOIN',
                                'RACE_FRESH_MIX', 'RACE_CANDIDATE'):
                        env.pop(key, None)
                    if strategy == 'fresh' and budget and round_index % 2:
                        env['RACE_FRESH_MIX'] = '1'
                    env.pop('RACE_DIVERSE', None)
                    env.pop('RACE_EXITS', None)
                    env.pop('RACE_ASSESS_WALLS', None)
                    env.pop('RACE_UNPRUNED', None)
                    env.pop('RACE_NO_JUMP_GUIDE', None)
                    for name in ('ICE_BIAS', 'MOMENTUM', 'GAIN_LIMIT', 'PREFIX', 'VARIATION', 'BRAKING_SECTOR'):
                        env.pop('RACE_' + name, None)
                    if width and job['corkscrew']:
                        profiles = ((.023, .46, 22, .11, 48, .05), (.027, .49, 22, .11, 38, 0),
                                    (.025, .42, 22, .20, 48, .03), (.028, .47, 21, .18, 40, .08))
                        clearance, lookahead, ice, momentum, gain, variation = profiles[round_index % len(profiles)]
                        env.update(RACE_CLEARANCE=str(clearance), RACE_LOOKAHEAD=str(lookahead),
                                   RACE_ICE_BIAS=str(ice), RACE_MOMENTUM=str(momentum),
                                   RACE_GAIN_LIMIT=str(gain), RACE_VARIATION=str(variation))
                    if width and strategy == 'mix' and source:
                        length = len(self.read_tas(source))
                        if job['corkscrew']:
                            horizon = min(horizon, length + 130)
                        if budget and round_index % 3 == 2 and length > 240:
                            fractions = (.30, .55, .72)
                            sector_round = round_index // 3
                            prefix = int(length * fractions[sector_round % len(fractions)])
                            if sector_round % 3 == 0 and horizon >= length:
                                env['RACE_BRAKING_SECTOR'] = str(1 + sector_round // 3 % 3)
                            elif prefix < horizon:
                                env['RACE_PREFIX'] = str(prefix)
                    if width:
                        if not budget or round_index % 2 == 0:
                            env['RACE_DIVERSE'] = '1'
                        if budget and round_index % 4 == 0:
                            env['RACE_EXITS'] = '1'
                        if job['assess_walls'] and (not budget or round_index % 8 == 4):
                            env.update(RACE_EXITS='1', RACE_ASSESS_WALLS='1')
                        env['RACE_UNPRUNED'] = '1'
                        if budget and round_index % 4 == 3:
                            env['RACE_NO_JUMP_GUIDE'] = '1'
                    guided = budget and strategy == 'mix' and width and source
                    change_line = guided and round_index % 6 == 3
                    if change_line:
                        attempt = round_index // 6
                        sectors = (1, 3, 2, 4, 6, 8, 0, 5, 7, 9)
                        lateral = .8 if attempt // len(sectors) % 2 == 0 else -.8
                        shape = (0, 2, 1)[attempt % 3]
                        env['RACE_RETIME'] = f'{sectors[attempt % len(sectors)]} 10 1 {lateral} {shape}'
                        width = min(width, 1300)
                    elif guided and round_index % 6 == 5:
                        # Start near the finish, then visit overlapping sectors farther upstream.
                        attempt = round_index // 6
                        sector = (7 - attempt * 3) % 10
                        gain = 1 + attempt // 10 % 3
                        env['RACE_RETIME'] = f'{sector} 10 {gain}'
                        width = min(width, 1600)
                    if guided and round_index % 12 == 8:
                        env['RACE_SWEEP'] = str(round_index // 12)
                        width = min(width, 900)
                    pass_source = source
                    scout = bool(budget and archive and source and width and not raw_search and not automatic
                                 and not clean_source.exists()
                                 and round_index % 6 == 2)
                    clean_search = scout or bool(job['clean_routes'] and budget and strategy == 'mix' and width
                                                 and round_index > 0 and round_index % 6 == 0)
                    refine_clean = clean_search and options[3] > 0 and clean_source.exists() and round_index % 12 == 0
                    if clean_search:
                        env.update(RACE_CLEAN='1', RACE_ROUTE=str(clean_source))
                        if source:
                            env['RACE_GLOBAL'] = str(source)
                        for key in ('RACE_RETIME', 'RACE_SWEEP', 'RACE_PREFIX', 'RACE_BRAKING_SECTOR'):
                            env.pop(key, None)
                        pass_source = clean_source if clean_source.exists() else None
                        width = min(width, 8500 if scout else 7000)
                        chunk = (4, 3)[round_index // 6 % 2]
                        if scout:
                            env.update(RACE_FRESH_MIX='1', RACE_DIVERSE='1', RACE_EXITS='1')
                        if refine_clean:
                            width = 0
                            trials = options[3]
                    if automatic:
                        now = time.monotonic()
                        if checkpoint.exists():
                            replay = checkpoint.read_bytes()
                            if replay != last_replay:
                                last_progress = now
                                last_replay = replay
                        bootstrap = (not source or (now-last_progress >= 40 and now-last_exploration >= 65
                                                    and job['started']+budget-now >= 32))
                        if bootstrap:
                            last_exploration = now
                    else:
                        bootstrap = raw_search and (not source or (budget and round_index % 7 == 0))
                    adaptive = bool(strategy == 'mix' and width and source and not clean_search and not bootstrap and
                                    (automatic or raw_search or job['deep'] or (budget and round_index % 6 in (0, 3))))
                    independent = bool(archive and budget and source and width and round_index % 12 == 11)
                    if independent:
                        pass_source = None
                        width = options[0]
                        env['RACE_GLOBAL'] = str(source)
                        env['RACE_FRESH_MIX'] = '1'
                        for key in ('RACE_RETIME', 'RACE_SWEEP', 'RACE_PREFIX', 'RACE_BRAKING_SECTOR'):
                            env.pop(key, None)
                    args = [*command, *(str(n) for n in (width, chunk, horizon, trials, seed))]
                    if pass_source:
                        args.append(str(pass_source))
                    job['phase'] = ('Ricerca prima di un rallentamento' if 'RACE_BRAKING_SECTOR' in env else
                                    'Ricerca dal tick ' + env['RACE_PREFIX'] if 'RACE_PREFIX' in env else
                                    'Esplorazione · guida percorso continuo'
                                    if 'RACE_NO_JUMP_GUIDE' in env else
                                    'Esplorazione · due orizzonti' if 'RACE_DIVERSE' in env else
                                    'Esplorazione dallo spawn' if width else 'Affinamento del miglior giro')
                    if refine_clean:
                        job['phase'] = 'Affinamento del giro senza collisioni'
                    elif clean_search:
                        job['phase'] = 'Esplorazione senza collisioni · archivio separato'
                    elif change_line:
                        job['phase'] = 'Ricostruzione con linea alternativa'
                    elif 'RACE_RETIME' in env:
                        job['phase'] = 'Ricostruzione di un settore a ritmo più alto'
                    elif 'RACE_SWEEP' in env:
                        job['phase'] = 'Ricostruzione a catena · tre settori'
                    elif 'RACE_EXITS' in env:
                        job['phase'] += (' · confronto uscite e contatti' if 'RACE_ASSESS_WALLS' in env
                                         else ' · confronto uscite')
                    if independent:
                        job['phase'] = 'Nuova linea dallo spawn · archivio settori'
                    if adaptive or bootstrap:
                        local_python = HERE / '.venv' / ('Scripts/python.exe' if os.name == 'nt' else 'bin/python')
                        python = sys.executable
                        if sys.prefix == sys.base_prefix and local_python.is_file():
                            python = str(local_python)
                    if bootstrap:
                        args = [python, str(HERE / 'ricerca_grezza.py'), *command, str(checkpoint),
                                archive_dir.name, str(clean_source), str(options[0]), str(options[1]),
                                str(options[2]), str(options[3]), str(seed), '--cycle', str(round_index),
                                '--probe', str(self.temp / 'probe.tas')]
                        if job['assess_walls']:
                            args.append('--assess-walls')
                        job['phase'] = 'Esplorazione dallo spawn · traiettorie in parallelo'
                    elif adaptive:
                        args = [python, str(HERE / 'ricerca_guidata.py'), *command[:3], str(source),
                                str(checkpoint), str(options[0]), str(seed), '--probe', str(self.temp / 'probe.tas'),
                                '--trials', str(min(options[3], 220_000) if raw_search or automatic else trials),
                                '--cycle', str(round_index // 3), '--archive', archive_dir.name,
                                '--clean-route', str(clean_source)]
                        if raw_search:
                            args.append('--from-spawn')
                        if automatic:
                            args.append('--rolling')
                        job['phase'] = 'Ricerca mirata · curve e raccordi'
                    elif archive:
                        alternate.with_suffix('.csv').unlink(missing_ok=True)
                        alternate.with_suffix('.tas').unlink(missing_ok=True)
                        env['RACE_CANDIDATE'] = str(alternate)
                    job['log'].clear()
                    process = subprocess.Popen(args, stderr=subprocess.PIPE, stdout=subprocess.DEVNULL,
                                               encoding='utf-8', env=env, start_new_session=os.name == 'posix')
                    job['process'] = process
                with process:
                    for line in process.stderr:
                        with self.lock:
                            job['log'].append(line.strip())
                    code = process.wait()
                with self.lock:
                    job['process'] = None
                    if job['reason']:
                        break
                if code == 0:
                    source = checkpoint
                    if archive and not adaptive and not bootstrap:
                        for candidate in (output, alternate):
                            if candidate.with_suffix('.csv').exists():
                                lap = Lap.read(candidate)
                                archive.add(lap)
                                if not lap.collisions and not clean_source.exists():
                                    publish(lap, clean_source)
                elif code == 1:
                    partial = self.read_tas(output.with_suffix('.tas'))
                else:
                    error = 'Il motore ha interrotto la ricerca.'
                    break
                if not budget and not (job['deep'] and strategy == 'mix' and options[0]
                                       and source and not adaptive):
                    break
            best = self.read_tas(checkpoint) if checkpoint.exists() else None
            if job['clean_routes'] and clean_source.exists():
                clean_best = self.read_tas(clean_source)
        except (OSError, ValueError) as exc:
            error, best = str(exc), None
        finally:
            if timer:
                timer.cancel()
            if archive_dir:
                archive_dir.cleanup()
        with self.lock:
            if clean_best:
                job['clean_tas'] = clean_best
            if best is not None:
                job.update(status='complete', tas=best)
            elif partial is not None:
                job.update(status='partial', tas=partial)
            else:
                job['status'] = 'cancelled' if job['reason'] else 'error'
            if error:
                job['log'].append(error)
            job['elapsed'] = int(time.monotonic() - job['started'])

    @staticmethod
    def read_tas(path):
        return [int(action) for action in path.read_text().split()]

    def snapshot(self):
        with self.lock:
            if not self.job:
                return {'status': 'idle'}
            job = self.job
            result = {key: list(value) if key == 'log' else value for key, value in job.items()
                      if key not in ('process', 'started')}
            if job['status'] == 'running':
                result['elapsed'] = int(time.monotonic() - job['started'])
                for key, name in [('revision', 'best.tas'), ('probe_revision', 'probe.tas')]:
                    try:
                        result[key] = str((self.temp / name).stat().st_mtime_ns)
                    except FileNotFoundError:
                        pass
            return result

    def preview(self, name):
        try:
            return self.read_tas(self.temp / name)
        except FileNotFoundError:
            return None

    @staticmethod
    def terminate(process):
        if process.poll() is not None:
            return
        try:
            if os.name == 'posix':
                os.killpg(process.pid, signal.SIGTERM)
            elif os.name == 'nt':
                result = subprocess.run(['taskkill', '/pid', str(process.pid), '/t', '/f'],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                if result.returncode and process.poll() is None:
                    process.terminate()
            else:
                process.terminate()
        except ProcessLookupError:
            pass
        except OSError:
            process.terminate()

    def stop(self, job, reason):
        with self.lock:
            if job is self.job and job['status'] == 'running' and not job['reason']:
                job['reason'] = reason
                if process := job.get('process'):
                    self.terminate(process)

    def cancel(self):
        if job := self.job:
            self.stop(job, 'user')


class Handler(BaseHTTPRequestHandler):
    def __init__(self, lab, *args, **kwargs):
        self.lab = lab
        super().__init__(*args, **kwargs)

    def send(self, body, content_type, status=200):
        self.send_response(status)
        self.send_header('Content-Type', content_type if content_type.startswith('image/') else content_type + '; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.end_headers()
        self.wfile.write(body)

    def json(self, data, status=200):
        self.send(json.dumps(data).encode(), 'application/json', status)

    def local_host(self):
        if self.headers.get('Host') == f'127.0.0.1:{self.server.server_port}':
            return True
        self.send_error(403)
        return False

    def do_GET(self):
        if not self.local_host():
            return
        if self.path in ASSETS:
            name, content_type = ASSETS[self.path]
            self.send((HERE / name).read_bytes(), content_type)
        elif self.path == '/api/job':
            self.json(self.lab.snapshot())
        elif self.path == '/api/preview':
            self.json({'tas': self.lab.preview('best.tas')})
        elif self.path == '/api/probe':
            self.json({'tas': self.lab.preview('probe.tas')})
        elif self.path == '/api/session':
            self.json({'token': self.lab.token})
        else:
            self.send_error(404)

    def do_POST(self):
        if not self.local_host():
            return
        if self.headers.get('X-Raceline-Token') != self.lab.token:
            self.send_error(403)
            return
        try:
            length = int(self.headers.get('Content-Length', 0))
            if not 0 < length <= 4_000_000:
                raise ValueError('Richiesta troppo grande o vuota.')
            data = json.loads(self.rfile.read(length))
            if self.path == '/api/start':
                self.lab.start(data)
                self.json({'status': 'running'})
            elif self.path == '/api/cancel':
                self.lab.cancel()
                self.json({'status': 'cancelling'})
            elif self.path == '/api/import':
                with tempfile.TemporaryDirectory(dir=self.lab.temp) as folder:
                    path = Path(folder) / 'track.litematic'
                    path.write_bytes(base64.b64decode(data['file'], validate=True))
                    self.json({'map': map_text(path), 'scene': scene_colors(path)})
            else:
                self.send_error(404)
        except (ValueError, TypeError, KeyError, IndexError, OSError, EOFError, struct.error) as error:
            self.json({'error': str(error)}, 400)

    def log_message(self, *_):
        pass


def main():
    parser = argparse.ArgumentParser(description='Raceline Lab')
    parser.add_argument('--port', type=int, default=0, help='Porta locale, predefinita automatica')
    parser.add_argument('--no-browser', action='store_true')
    parser.add_argument('--raw-corkscrew', action='store_true',
                        help='Avvia cinque minuti di ricerca da zero su Corkscrew Tunnel')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='raceline-lab-') as temp:
        lab = Lab(temp)
        with ThreadingHTTPServer(('127.0.0.1', args.port), partial(Handler, lab)) as server:
            address = f'http://127.0.0.1:{server.server_port}'
            print(f'Raceline Lab · {address} · Ctrl+C per uscire', flush=True)
            try:
                if args.raw_corkscrew:
                    lab.start({'map': (HERE / 'corkscrew.map').read_text(),
                               'course': (HERE / 'corkscrew-short.course').read_text(),
                               'automatic': True, 'budget_seconds': 300}, launch_raw=True)
                if not args.no_browser:
                    webbrowser.open(address)
                server.serve_forever()
            except KeyboardInterrupt:
                lab.cancel()
                if lab.job:
                    lab.worker.join()
                if lab.job:
                    lab.worker.join(timeout=2)


if __name__ == '__main__':
    main()
