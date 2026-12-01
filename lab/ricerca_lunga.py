"""Search continuously, keeping the fastest verified collision-free replay."""
import argparse
import csv
from concurrent.futures import ProcessPoolExecutor, as_completed
import json
import math
import os
from pathlib import Path
import random
import subprocess
import tempfile
import time
from types import SimpleNamespace

import numpy as np

from controllo import MULTI_TICK_GAIN, clock, read_sector, search_window


def engine_environment():
    return {key: value for key, value in os.environ.items() if not key.startswith("RACE_")}


def search(task):
    kind, reference, directory, engine, map_path, course, horizon, options = task
    directory.mkdir(parents=True, exist_ok=True)
    if kind in ("continuous", "continuous-explore"):
        start, end, width, gains, flexible, bias, exit_scale, project, staged, first_gain = options
        args = SimpleNamespace(map=map_path, course=course,
            engine=engine, rejoin_ticks=horizon, save_ticks=gains, contact_mode=False,
            raccordo_flessibile=flexible, senza_collisioni=True, width=width,
            spostamento=bias, margine_raccordo=exit_scale, esplora=kind.endswith("-explore"),
            previsione=project, staged=staged, first_gain=first_gain,
            engine_env=engine_environment())
        elapsed, result, _ = search_window(args, reference.with_suffix(".csv"),
            reference.with_suffix(".tas"), start, end, directory)
        return elapsed, result
    output = directory / "result"
    env = dict(engine_environment(), RACE_CLEAN="1")
    if kind.startswith("retime"):
        sector, sectors, gain, lateral, shape, width = options
        env["RACE_RETIME"] = f"{sector} {sectors} {gain} {lateral} {shape}"
        if kind == "retime-explore":
            env["RACE_ALLOW_SLOWER"] = "1"
        trials, seed = 0, 42
    else:
        trials, seed = options
        width = 0
        env["RACE_CHECKPOINT"] = str(directory / "progress.tas")
    with (directory / "engine.log").open("w") as log:
        subprocess.run([str(engine), str(map_path), str(course), str(output),
            str(width), "1", str(horizon), str(trials), str(seed), str(reference.with_suffix(".tas"))],
            env=env, check=True, stdout=log, stderr=log)
    return clock(output.with_suffix(".csv"))[0], output


def verify_seed(source, engine, map_path, course):
    with tempfile.TemporaryDirectory(prefix="verify-", dir=source.parent) as temporary:
        verified = Path(temporary) / "reference"
        subprocess.run([str(engine), str(map_path), str(course), str(verified), "0", "1",
            "1", "0", "42", str(source.with_suffix(".tas"))], check=True, stdout=subprocess.DEVNULL,
            env=engine_environment())
        trace = verified.with_suffix(".csv")
        clock(trace)
        with trace.open(newline="") as stream:
            if any(int(row["collisions"]) for row in csv.DictReader(stream)):
                raise ValueError(f"Il TAS {source.with_suffix('.tas')} contiene collisioni.")
        trace.replace(source.with_suffix(".csv"))


def publish(source, destination):
    pending = destination.with_name(destination.name + ".tmp")
    pending.write_bytes(source.read_bytes())
    pending.replace(destination)


def checkpoint(source, destination):
    for suffix in (".csv", ".tas"):
        publish(source.with_suffix(suffix), destination.with_suffix(suffix))


def discover_lap(engine, map_path, course, directory, horizon, index, seed, deadline):
    width = (1800, 2200, 2600, 3200)[index % 4]
    if index >= 4:
        width = min(7000, width + 450*(index//4))
    chunk = (4, 3, 5, 4, 6)[index % 5]
    lookahead = (.46, .39, .50, .33, .53)[index % 5]
    env = engine_environment()
    env.update(RACE_CLEAN="1", RACE_BLEND="1", RACE_DIVERSE="1", RACE_EXITS="1",
               RACE_CLEARANCE=".023", RACE_LOOKAHEAD=str(lookahead),
               RACE_MOMENTUM=".11", RACE_ICE_BIAS="22", RACE_GAIN_LIMIT="48", RACE_VARIATION=".05")
    if index % 3 != 0:
        env["RACE_FRESH_MIX"] = "1"
    output = directory / f"candidate-{index}"
    with output.with_suffix(".log").open("w") as log:
        process = subprocess.run([str(engine), str(map_path), str(course), str(output),
            str(width), str(chunk), str(horizon), "0", str(seed)],
            env=env, timeout=max(.1, deadline-time.monotonic()), stdout=log, stderr=log)
    if process.returncode == 1:
        return None
    if process.returncode:
        lines = output.with_suffix(".log").read_text().splitlines()
        detail = lines[-1] if lines else f"Codice di uscita {process.returncode}."
        raise ValueError(f"Ricerca da zero interrotta. {detail}")
    return clock(output.with_suffix(".csv"))[0], output


def report_scout(attempt, score, started):
    print(json.dumps(dict(event="discovered", attempt=attempt, time=score*.05,
                          seconds=round(time.monotonic()-started, 2))), flush=True)


def bootstrap(args, root, engine, map_path, course, best, deadline, directory, pool):
    rng = random.Random(args.seed)
    started = deadline-args.minutes*60
    pending = {}
    index = 0
    while pending or time.monotonic() < deadline:
        while (len(pending) < args.jobs and time.monotonic() < deadline
               and not (root/"stop").exists()):
            future = pool.submit(discover_lap, engine, map_path, course, directory,
                                 args.horizon, index, rng.randrange(2**32), deadline)
            pending[future] = index
            index += 1
        if not pending:
            break
        future = next(as_completed(pending))
        attempt = pending.pop(future)
        try:
            result = future.result()
        except subprocess.TimeoutExpired:
            continue
        if result is None:
            continue
        score, candidate = result
        report_scout(attempt, score, started)
        checkpoint(candidate, best)
        if args.publish:
            publish(best.with_suffix(".tas"), args.publish)
        return pending
    raise ValueError("La ricerca da zero non ha trovato un giro completo nel tempo disponibile.")


def archive_scout(candidate, score, root, alternatives, scores):
    replay = candidate.with_suffix(".tas").read_bytes()
    if any(replay == source.with_suffix(".tas").read_bytes() for source in alternatives):
        return
    if len(alternatives) < 2:
        name = "alternate" if not alternatives else "alternate2"
        target = root/name
        alternatives.append(target)
    else:
        target = max(alternatives, key=scores.get)
        if score >= scores[target]:
            return
    checkpoint(candidate, target)
    scores[target] = score


class Scheduler:
    def __init__(self, rng, from_scratch):
        self.rng = rng
        self.from_scratch = from_scratch
        self.attempts = np.zeros(18, dtype=int)
        self.rewards = np.zeros(18)
        self.gain = [4 if from_scratch else 1 for _ in range(18)]
        self.coarse_attempts = 0
        self.coarse_wins = 0
        self.profiles = {}

    def coarse_active(self):
        return self.from_scratch and (self.coarse_attempts < 4 or
                                      5*self.coarse_wins >= self.coarse_attempts)

    def profile(self, source):
        path = source.with_suffix(".csv")
        timestamp = path.stat().st_mtime_ns
        cached = self.profiles.get(path)
        if cached and cached[0] == timestamp:
            return cached[1:]
        data = read_sector(path)
        speed = np.linalg.norm(data[:, 2:4], axis=1)
        windows = np.array_split(np.maximum(0., speed[:-24]-speed[24:]), 18)
        pressure = np.array([np.mean(window) if len(window) else 0. for window in windows])
        pressure /= max(1., pressure.max())
        result = (len(data)-1, pressure)
        self.profiles[path] = (timestamp, *result)
        return result

    def task(self, reference, index, explore):
        count, pressure = self.profile(reference)
        if count < 8 or index % 9 == 0:
            trials = 520_000 if self.coarse_active() and self.coarse_wins and index < 90 else 1_100_000
            return count, None, "refine", (trials, self.rng.randrange(2**31))
        weights = (1 + pressure + self.rewards) / np.sqrt(1 + self.attempts)
        # Keep covering the full lap while learning which sectors produce gains.
        sector = self.rng.choices(range(len(weights)), weights)[0]
        self.attempts[sector] += 1
        if index % 7 == 0:
            kind = "retime-explore" if explore else "retime"
            bias = self.rng.choice([-1.8, -.7, .7, 1.8])
            return count, sector, kind, (sector, 18, 0 if explore else 1, bias,
                                        self.rng.randrange(3), 2300)
        span = min(count-3, self.rng.choice([115, 160, 200, 235, 275, 305, 350, 390]))
        remaining = count-3-span
        begin = min(remaining, max(0, round(remaining*sector/17)+self.rng.randint(-40, 40)))
        bias = self.rng.choice([-2.5, -1.2, 0., 1.2, 2.5])
        flexible = self.rng.random() < .6
        width = self.rng.choice([1700, 2200, 3000, 3900])
        kind = "continuous-explore" if explore else "continuous"
        coarse = self.coarse_active() and not explore and index % 3 != 0 and self.gain[sector] > 1
        if coarse:
            target = min(self.gain[sector], max(2, span//55))
            gains = list(dict.fromkeys((target, max(1,target//2), 1)))
        else:
            gains = [1, 2] if index % 5 == 0 else [1]
        return count, sector, kind, (begin, begin+span, width, gains, flexible, bias,
                                    1.5 if bias else 1., index % 8 == 0,
                                    not explore and index % 3 != 0, coarse)

    def observe(self, sector, gain, coarse):
        if sector is not None and gain > 0:
            self.rewards[sector] = .85*self.rewards[sector] + min(2., gain)
        if coarse:
            self.coarse_attempts += 1
            self.coarse_wins += gain >= MULTI_TICK_GAIN
            if gain <= .05:
                self.gain[sector] = max(1, self.gain[sector]-1)
            elif gain >= self.gain[sector]*.75:
                self.gain[sector] = min(7, self.gain[sector]+1)


def run(args, root, engine, map_path, course, best, alternatives, stop, pool, scouts):
    elapsed, _ = clock(best.with_suffix(".csv"))
    scores = {source: clock(source.with_suffix(".csv"))[0] for source in alternatives}
    sequence = root / "task.txt"
    index = int(sequence.read_text()) if sequence.exists() else 0
    scheduler = Scheduler(random.Random(args.seed + index), args.from_scratch)
    completed = 0
    pending = {}
    print(json.dumps(dict(event="start", best=elapsed*.05, workers=args.jobs,
                          seconds=round(time.monotonic()-(stop-args.minutes*60), 2))), flush=True)
    while pending or scouts or time.monotonic() < stop:
        while len(pending)+len(scouts) < args.jobs and time.monotonic() < stop and not (root/"stop").exists():
            index += 1
            explore = index % 5 == 0 and bool(alternatives)
            source = alternatives[(index//5-1) % len(alternatives)] if explore else best
            if scheduler.coarse_active() and explore and scores[source] > elapsed+4 and index % 15:
                source, explore = best, False
            source_score = scores[source] if explore else elapsed
            count, sector, kind, options = scheduler.task(source, index, explore)
            scratch = tempfile.TemporaryDirectory(prefix="task-", dir=root)
            snapshot = Path(scratch.name) / "reference"
            for suffix in (".csv", ".tas"):
                os.link(source.with_suffix(suffix), snapshot.with_suffix(suffix))
            future = pool.submit(search, (kind, snapshot, snapshot.parent/"trial", engine,
                                          map_path, course, count+20, options))
            pending[future] = (scratch, index, source, source_score, sector, kind, options)
            sequence.write_text(str(index))
        if not pending and not scouts:
            break
        # Refill a worker as soon as it completes instead of waiting for a whole batch.
        future = next(as_completed((*pending, *scouts)))
        if future in scouts:
            attempt = scouts.pop(future)
            try:
                result = future.result()
            except (OSError, ValueError, subprocess.SubprocessError) as error:
                print(json.dumps(dict(event="discovery_error", attempt=attempt, error=str(error))), flush=True)
                continue
            if result is not None:
                score, candidate = result
                report_scout(attempt, score, stop-args.minutes*60)
                if score < elapsed:
                    archive_scout(best, elapsed, root, alternatives, scores)
                    checkpoint(candidate, best)
                    elapsed = score
                    if args.publish:
                        publish(best.with_suffix(".tas"), args.publish)
                elif candidate.with_suffix(".tas").read_bytes() != best.with_suffix(".tas").read_bytes():
                    archive_scout(candidate, score, root, alternatives, scores)
            continue
        scratch, task, source, source_score, sector, kind, options = pending.pop(future)
        try:
            score, candidate = future.result()
            completed += 1
            coarse = kind == "continuous" and options[-1]
            was_coarse = scheduler.coarse_active()
            scheduler.observe(sector, source_score-score, coarse)
            if was_coarse and not scheduler.coarse_active():
                print(json.dumps(dict(event="fine_search", task=task,
                                      multi_tick_wins=scheduler.coarse_wins,
                                      coarse_attempts=scheduler.coarse_attempts)), flush=True)
            if source in scores and score < scores[source]:
                scores[source] = score
                checkpoint(candidate, source)
            elif (source in scores and kind.endswith("-explore") and
                  scores[source] == source_score and 0 < score-source_score <= 2 and score <= elapsed+4):
                # Keep a competitive branch even when its first step costs a little time.
                scores[source] = score
                checkpoint(candidate, source)
            if score < elapsed:
                elapsed = score
                checkpoint(candidate, best)
                if args.publish:
                    publish(best.with_suffix(".tas"), args.publish)
                print(json.dumps(dict(event="improved", task=task, best=elapsed*.05,
                                      kind=kind, params=options)), flush=True)
            if completed % 25 == 0:
                print(json.dumps(dict(event="progress", tasks=completed, best=elapsed*.05,
                                      alternatives=[score*.05 for score in scores.values()])), flush=True)
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
            print(json.dumps(dict(event="error", task=task, kind=kind, error=str(error))), flush=True)
        finally:
            scratch.cleanup()
    print(json.dumps(dict(event="end", tasks=completed, best=elapsed*.05)), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--directory", type=Path, required=True)
    parser.add_argument("--engine", type=Path, required=True)
    parser.add_argument("--map", type=Path, default=Path("corkscrew.map"))
    parser.add_argument("--course", type=Path, default=Path("corkscrew-short.course"))
    parser.add_argument("--minutes", type=float, default=360)
    parser.add_argument("--jobs", type=int, default=7)
    parser.add_argument("--seed", type=int, default=7097)
    parser.add_argument("--from-scratch", action="store_true", help="Find the first lap without a TAS.")
    parser.add_argument("--horizon", type=int, default=4000, help="Maximum ticks for a new lap.")
    parser.add_argument("--publish", type=Path, help="Write the best TAS here after each improvement.")
    args = parser.parse_args()
    root = args.directory.resolve()
    engine = args.engine.resolve()
    map_path, course = args.map.resolve(), args.course.resolve()
    best = root / "best"
    alternatives = [root / name for name in ("alternate", "alternate2")
                    if (root / name).with_suffix(".tas").exists()]
    if not math.isfinite(args.minutes) or args.minutes <= 0 or args.jobs <= 0 or args.horizon <= 0:
        parser.error("Minutes, jobs and horizon must be positive.")
    stop = time.monotonic() + args.minutes*60
    try:
        if args.from_scratch:
            root.mkdir(parents=True, exist_ok=True)
            if best.with_suffix(".tas").exists() or alternatives:
                parser.error("Per la ricerca da zero scegli una cartella senza replay.")
            if args.publish and args.publish.exists():
                parser.error("Per la ricerca da zero scegli un file di pubblicazione nuovo.")
            print(json.dumps(dict(event="discovery_start", workers=args.jobs, horizon=args.horizon)), flush=True)
        with tempfile.TemporaryDirectory(prefix="discovery-", dir=root) as temporary, \
                ProcessPoolExecutor(max_workers=args.jobs) as pool:
            scouts = {}
            if args.from_scratch:
                scouts = bootstrap(args, root, engine, map_path, course, best, stop, Path(temporary), pool)
            for reference in [best, *alternatives]:
                verify_seed(reference, engine, map_path, course)
            if not alternatives and not scouts:
                alternatives = [root / "alternate"]
                checkpoint(best, alternatives[0])
            if args.publish:
                publish(best.with_suffix(".tas"), args.publish)
            run(args, root, engine, map_path, course, best, alternatives, stop, pool, scouts)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
