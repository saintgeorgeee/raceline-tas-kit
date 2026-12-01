"""Explore independent lines from spawn and keep only verified complete replays."""
import argparse
from concurrent.futures import ThreadPoolExecutor, as_completed
import csv
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

from ricerca_guidata import Lap, SectorArchive, publish


# Each profile changes the steering granularity and what the beam values.
# The first profile is the ordinary mixed search, with its live preview enabled.
PROFILES = (
    (0, 1., .46, .023, .11, 22, .05, False, False),
    (-1, .88, .44, .025, .12, 28, .04, True, True),
    (-1, 1., .49, .027, .11, 22, 0., False, False),
    (0, .82, .35, .018, .17, 28, .04, False, True),
    (-2, .78, .42, .026, .18, 30, .06, False, False),
    (1, .92, .52, .035, .08, 13, .035, False, True),
    (-2, .80, .48, .028, .09, 25, .055, True, False),
)


def run_scout(args, index, folder):
    offset, fraction, look, clearance, momentum, ice, variation, clean, mixed = PROFILES[index]
    cycle = args.cycle
    chunk = max(1, min(30, args.chunk+offset))
    seed = (args.seed+997*index) % 2**32
    width = max(1, round(args.width*fraction))
    env = {key: value for key, value in os.environ.items() if not key.startswith("RACE_")}
    env.update(RACE_BLEND="1", RACE_DIVERSE="1", RACE_EXITS="1", RACE_UNPRUNED="1",
               RACE_LOOKAHEAD=str(look), RACE_CLEARANCE=str(clearance),
               RACE_MOMENTUM=str(momentum), RACE_ICE_BIAS=str(ice), RACE_GAIN_LIMIT="48",
               RACE_VARIATION=str(variation))
    if clean:
        env["RACE_CLEAN"] = "1"
    if mixed:
        env["RACE_FRESH_MIX"] = "1"
    if args.assess_walls or index % 3 == 2:
        env["RACE_ASSESS_WALLS"] = "1"
    if cycle % 2 and index % 3 == 1:
        env["RACE_NO_JUMP_GUIDE"] = "1"
    if index == 0 and args.probe:
        env["RACE_PROBE"] = args.probe
    path = folder/f"scout-{index}"
    env["RACE_CHECKPOINT"] = str(path.with_suffix(".progress"))
    command = [args.engine, args.map, args.course, path, str(width), str(chunk),
               str(args.horizon), str(min(80_000, args.trials//3)), str(seed)]
    with path.with_suffix(".log").open("w") as log:
        result = subprocess.run(command, env=env, stdout=log, stderr=log)
    if result.returncode not in (0, 1):
        lines = path.with_suffix(".log").read_text().splitlines()
        print(f"Esplorazione {index+1} interrotta · {lines[-1] if lines else result.returncode}",
              file=sys.stderr, flush=True)
        return None
    return result.returncode, path


def main():
    parser = argparse.ArgumentParser()
    for name in ("engine", "map", "course", "output", "checkpoint", "archive", "clean_route"):
        parser.add_argument(name, type=Path)
    for name in ("width", "chunk", "horizon", "trials", "seed"):
        parser.add_argument(name, type=int)
    parser.add_argument("--probe")
    parser.add_argument("--cycle", type=int, default=0)
    parser.add_argument("--assess-walls", action="store_true")
    args = parser.parse_args()
    archive = SectorArchive(args.archive)
    previous = archive.laps()
    best = min(previous, key=lambda lap: lap.rank, default=None)
    clean = min((lap for lap in previous if not lap.collisions), key=lambda lap: lap.rank, default=None)
    workers = min(len(PROFILES), max(1, (os.cpu_count() or 1)-2))
    if args.cycle:
        # Spend less time looking for new complete laps once refinement has started.
        workers = min(workers, 4)
        indexes = (0, 1, 3, 4) if args.cycle % 2 else (0, 2, 5, 6)
        indexes = indexes[:workers]
    else:
        indexes = range(workers)
    print(f"Esplorazione dallo spawn · {workers} ricerche indipendenti", file=sys.stderr, flush=True)
    partial = None
    with tempfile.TemporaryDirectory(prefix="scouts-", dir=args.output.parent) as temporary:
        folder = Path(temporary)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for future in as_completed(pool.submit(run_scout, args, index, folder) for index in indexes):
                outcome = future.result()
                if outcome is None:
                    continue
                code, path = outcome
                if code == 0:
                    candidate = Lap.read(path)
                    if best is None or candidate.rank < best.rank:
                        publish(candidate, args.checkpoint)
                        best = candidate
                        print(f"Giro verificato dallo spawn · {best.elapsed*.05:.6f} s",
                              file=sys.stderr, flush=True)
                    if not candidate.collisions and (clean is None or candidate.rank < clean.rank):
                        publish(candidate, args.clean_route)
                        clean = candidate
                    archive.add(candidate)
                else:
                    with path.with_suffix(".csv").open(newline="") as stream:
                        for last in csv.DictReader(stream):
                            pass
                    progress = (bool(int(last["start"])), int(last["checkpoint"]),
                                abs(int(last["winding"])), int(last["tick"]))
                    if partial is None or progress > partial[0]:
                        partial = progress, path
        if best:
            return 0
        if partial:
            shutil.copyfile(partial[1].with_suffix(".tas"), args.output.with_suffix(".tas"))
            return 1
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
