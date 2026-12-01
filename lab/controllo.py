"""Generate a relaxed minimum-time sector, then reconstruct its key presses."""
import argparse
from concurrent.futures import ProcessPoolExecutor
import csv
import math
import os
from pathlib import Path
import re
import subprocess
import tempfile

import casadi as ca
import numpy as np

HULL = .6875
DT = .05
MULTI_TICK_GAIN = 1.35


def read_sector(path):
    with open(path, newline="") as stream:
        rows = list(csv.DictReader(stream))
    return np.array([[float(r["x"]), float(r["z"]), float(r["vx"]), float(r["vz"]),
                      math.radians(float(r["yaw"])), math.radians(float(r["omega"]))]
                     for r in rows])


class Grid:
    def __init__(self, path):
        with open(path) as stream:
            self.x, self.z, self.width, self.depth = map(int, next(stream).split())
            rows = stream.read().splitlines()
        tiles = np.frombuffer("".join(rows).encode("ascii"), dtype=np.uint8)
        floor, walls = tiles.reshape(2, self.depth, self.width)
        self.ice = self.integral((floor == ord("B")) | (floor == ord("I")))
        self.blocked_tiles = (floor == ord("G")) | (walls == ord("#"))
        self.blocked = self.integral(self.blocked_tiles)

    @staticmethod
    def integral(mask):
        counts = mask.cumsum(axis=0, dtype=np.int32).cumsum(axis=1, dtype=np.int32)
        return np.pad(counts, ((1, 0), (1, 0)))

    def on_ice(self, points):
        origin = np.array([self.x, self.z])
        shape = np.array([self.width, self.depth])
        left, top = np.moveaxis(np.clip(np.floor(points-HULL)-origin, 0, shape).astype(int), -1, 0)
        right, bottom = np.moveaxis(np.clip(np.ceil(points+HULL)-origin, 0, shape).astype(int), -1, 0)

        def count(table):
            return table[bottom, right]-table[top, right]-table[bottom, left]+table[top, left]

        return (count(self.ice) > 0) & (count(self.blocked) == 0)


def corridor(grid, reference, spacing=.25):
    tangent = np.gradient(reference[:, :2], axis=0)
    tangent /= np.maximum(1e-9, np.linalg.norm(tangent, axis=1, keepdims=True))
    normal = np.column_stack((-tangent[:, 1], tangent[:, 0]))
    offsets = np.array([-1, 1])[:, None] * np.arange(spacing, 13, spacing)
    points = reference[:, None, None, :2] + offsets[None, :, :, None]*normal[:, None, None, :]
    supported = grid.on_ice(points)
    bounds = spacing*np.logical_and.accumulate(supported, axis=2).sum(axis=2)
    return tangent, normal, bounds


def solve(reference, grid, ticks, contact_mode=False, flexible_exit=False, exit_scale=1.,
          lateral_bias=0., *, finish=None, turn_biases=(), finish_weight=24., rhythm_window=None):
    indexes = np.linspace(0, len(reference)-1, ticks+1)
    if rhythm_window:
        begin, end = rhythm_window
        gain = len(reference)-1-ticks
        base = np.arange(ticks+1, dtype=float)
        phase = np.clip((base-begin)/max(1, end-begin-gain), 0., 1.)
        indexes = base+gain*phase**2*(3-2*phase)
    original = np.arange(len(reference))
    warm = np.column_stack([np.interp(indexes, original, component)
                            for component in reference.T])
    origin = warm[0, :2].copy()
    tangent, normal, bounds = corridor(grid, warm, .05 if finish else .25)
    warm[:, :2] -= origin
    problem = ca.Opti()
    states = problem.variable(6, ticks+1)
    controls = problem.variable(2, ticks)
    slack = problem.variable(1, ticks+1)
    problem.subject_to(problem.bounded(0, slack, 2.5))
    problem.subject_to(problem.bounded(-.1, controls[0, :], .8))
    problem.subject_to(problem.bounded(-1, controls[1, :], 1))
    problem.subject_to(states[:, 0] == warm[0, :])
    exit_cost = 0
    if finish:
        left, right, z, direction = finish
        inset = min(.08, (right-left)/4)
        problem.subject_to(problem.bounded(left+inset-origin[0], states[0, -1],
                                           right-inset-origin[0]))
        finish_progress = direction*(states[1, -1] + origin[1] - z)
        problem.subject_to(problem.bounded(-4, finish_progress, 8))
        exit_cost = -finish_weight*finish_progress
    elif flexible_exit:
        limits = ca.DM([.85, .85, 2.5, 2.5, math.radians(5), math.radians(.8)])
        residual = (states[:, -1] - ca.DM(warm[-1, :])) / (limits*exit_scale)
        problem.subject_to(problem.bounded(-1, residual, 1))
        exit_cost = .15 * ca.sumsqr(residual)
    else:
        problem.subject_to(states[:, -1] == warm[-1, :])

    damping = .989
    omega = damping*states[5, :-1] + math.pi/180*controls[1, :]
    heading = states[4, :-1] + omega
    velocity = damping*states[2:4, :-1] + ca.vertcat(
        ca.sin(heading)*controls[0, :], -ca.cos(heading)*controls[0, :])
    position = states[:2, :-1] + DT*velocity
    if contact_mode:
        position = ca.MX(position)
        velocity = ca.MX(velocity)
        used = set()
        for sample in range(1, len(reference)):
            for axis in range(2):
                if abs(reference[sample, 2+axis]) > 1e-8 or abs(reference[sample-1, 2+axis]) < 2:
                    continue
                tick = max(1, min(ticks, round(sample*ticks/(len(reference)-1))))-1
                if (axis, tick) in used:
                    continue
                used.add((axis, tick))
                boundary = reference[sample, axis]-origin[axis]
                side = math.copysign(1, reference[sample-1, 2+axis])
                problem.subject_to(side*(position[axis, tick]-boundary) >= 0)
                position[axis, tick] = boundary
                velocity[axis, tick] = 0
    problem.subject_to(states[:, 1:] == ca.vertcat(
        position, velocity, states[4, :-1] + omega, omega))

    offsets = states[:2, :] - ca.DM(warm[:, :2].T)
    longitudinal = ca.sum1(offsets * ca.DM(tangent.T))
    lateral = ca.sum1(offsets * ca.DM(normal.T))
    max_offset = 22 if finish else 14
    problem.subject_to(problem.bounded(-max_offset, longitudinal, max_offset))
    problem.subject_to(lateral >= -ca.DM(bounds[:, 0]).T - slack)
    problem.subject_to(lateral <= ca.DM(bounds[:, 1]).T + slack)
    lateral_cost = (.002 if finish else .006)*ca.sumsqr(lateral)
    if lateral_bias:
        offset = lateral_bias * np.sin(np.linspace(0, math.pi, ticks+1))**2
        lateral_cost += .035*ca.sumsqr(lateral - ca.DM(offset).T)
    for center, radius, bias in turn_biases:
        mask = np.maximum(0, 1-((indexes-center)/radius)**2)**2
        lateral_cost += .065*ca.sumsqr(ca.DM(mask).T*(lateral-bias))
    problem.minimize(exit_cost + (1200 if finish else 400)*ca.sumsqr(slack) + lateral_cost
                     + (.001 if finish else .003)*ca.sumsqr(longitudinal) + .12*ca.sumsqr(.8-controls[0, :])
                     + .007*ca.sumsqr(controls[1, 1:]-controls[1, :-1]))
    problem.set_initial(states, warm.T)
    problem.set_initial(controls[0, :], .8)
    problem.set_initial(controls[1, :], np.clip(
        np.diff(warm[:, 5], prepend=warm[0, 5])[1:]*180/math.pi, -1, 1))
    problem.set_initial(slack, 0)
    problem.solver("ipopt", {"print_time": False}, {
        "print_level": 0, "sb": "yes", "max_iter": 220,
        "tol": 1e-6, "acceptable_tol": 1e-4, "acceptable_iter": 5,
    })
    result = None
    cuts = set()
    for iteration in range(3 if finish else 1):
        try:
            result = problem.solve()
        except RuntimeError:
            break
        if not finish or iteration == 2:
            break
        positions = result.value(states).T[:, :2] + origin
        added = False
        for tick in np.flatnonzero(~grid.on_ice(positions)):
            if not 0 < tick < ticks:
                continue
            x, z = positions[tick]
            nominal = warm[tick, :2] + origin
            for row in range(math.floor(z-HULL), math.ceil(z+HULL)):
                for column in range(math.floor(x-HULL), math.ceil(x+HULL)):
                    r, c = row-grid.z, column-grid.x
                    if not (0 <= r < grid.depth and 0 <= c < grid.width and grid.blocked_tiles[r, c]):
                        continue
                    faces = ((0, -1, column-HULL), (0, 1, column+1+HULL),
                             (1, -1, row-HULL), (1, 1, row+1+HULL))
                    legal = [face for face in faces if face[1]*(nominal[face[0]]-face[2]) >= .006]
                    if not legal:
                        continue
                    axis, direction, bound = min(legal, key=lambda face:
                        abs(positions[tick, face[0]]-face[2]))
                    cut = tick, axis, direction, bound
                    if cut in cuts:
                        continue
                    cuts.add(cut)
                    added = True
                    problem.subject_to(direction*(states[axis, tick] + origin[axis] - bound) >= .006)
        if not added:
            break
        for variable in (states, controls, slack):
            problem.set_initial(variable, result.value(variable))
    if result is None:
        return None
    trace = result.value(states).T
    endpoints = [0] if flexible_exit or finish else [0, -1]
    if not np.allclose(trace[endpoints], warm[endpoints], rtol=0, atol=1e-5):
        return None
    trace[endpoints] = warm[endpoints]
    trace[:, :2] += origin
    trace[:, 4:6] *= 180/math.pi
    return trace, float(np.max(result.value(slack)))


def clock(path):
    with path.open(newline="") as stream:
        finish = None
        for finish in csv.DictReader(stream):
            pass
    if not finish or finish["finished"] != "1":
        raise ValueError(f"Il CSV {path} deve contenere un giro completo.")
    start = int(finish["start"])
    elapsed = int(finish["tick"]) - start
    elapsed += float(finish.get("finishPhase", 0)) - float(finish.get("startPhase", 0))
    return elapsed, start


def automatic_windows(states, start, count, span, phase):
    # Cover the timed lap and leave room to change its entry before the timing line.
    first = max(0, start - span//2)
    last = len(states)-2
    span = min(span, last-first)
    if span < 3:
        return []
    starts = np.linspace(first, last-span, count).round().astype(int)
    if phase % 2 and count > 1:
        starts = (starts[:-1] + starts[1:]) // 2
        starts = np.append(starts, last-span)
    return [(int(begin), int(begin+span)) for begin in dict.fromkeys(starts)]


def search_window(args, source_csv, source_tas, start, end, directory):
    states = read_sector(source_csv)
    grid = Grid(args.map)
    baseline = states[start:end+1]
    rejoin = min(end + args.rejoin_ticks, len(states)-2)
    path = directory / "target.txt"
    attempt = directory / "attempt"
    best_path = directory / "best"
    best = math.inf
    messages = []
    staged = getattr(args, "staged", False)
    first_gain = getattr(args, "first_gain", False)
    reference_time = clock(source_csv)[0] if staged or first_gain else 0.
    for gain in args.save_ticks:
        ticks = end-start-gain
        if ticks < 2:
            continue
        flexible = args.raccordo_flessibile and rejoin > end + 1
        solved = solve(baseline, grid, ticks, args.contact_mode, flexible,
                       getattr(args, "margine_raccordo", 1.), getattr(args, "spostamento", 0.))
        if solved is None:
            messages.append(f"{gain} tick: nessuna soluzione continua trovata")
            continue
        trace, slack = solved
        messages.append(f"{gain} tick: soluzione continua, margine rilassato {slack:.3f} blocchi")
        bridge = states[end+1:rejoin+1].copy()
        bridge[:, 4:6] *= 180/math.pi
        if flexible:
            nominal = states[end].copy()
            nominal[4:6] *= 180/math.pi
            horizon = min(32, len(bridge))
            fraction = np.arange(1, horizon+1)/horizon
            delta = trace[-1] - nominal
            position, velocity = [0, 1, 4], [2, 3, 5]
            duration = horizon * np.array([DT, DT, 1.])
            fade = (1-fraction)**2 * (1+2*fraction)
            tangent = fraction*(1-fraction)**2
            bridge[:horizon, position] += (
                fade[:, None]*delta[position] + tangent[:, None]*duration*delta[velocity])
            bridge[:horizon, velocity] += (
                (6*fraction*(fraction-1))[:, None]*delta[position]/duration
                + ((1-fraction)*(1-3*fraction))[:, None]*delta[velocity])
        trace = np.vstack((trace, bridge))
        np.savetxt(path, trace, header=f"{start} {rejoin} {len(trace)-1}", comments="")
        env = dict(getattr(args, "engine_env", os.environ), RACE_TRACE=str(path))
        env.pop("RACE_CHECKPOINT", None)
        env.pop("RACE_ALLOW_SLOWER", None)
        env.pop("RACE_TRACE_PROJECT", None)
        if getattr(args, "esplora", False):
            env["RACE_ALLOW_SLOWER"] = "1"
        if getattr(args, "previsione", False):
            env["RACE_TRACE_PROJECT"] = "1"
        if args.senza_collisioni:
            env["RACE_CLEAN"] = "1"
        widths = (max(480, args.width//3), args.width) if staged else (args.width,)
        for width in widths:
            result = subprocess.run([
                str(args.engine.resolve()), str(args.map), str(args.course), str(attempt),
                str(width), "1", str(len(states)+20), "0", "42", str(source_tas),
            ], env=env, check=True, capture_output=True, text=True)
            messages.extend((result.stderr.strip(), result.stdout.strip()))
            elapsed, _ = clock(attempt.with_suffix(".csv"))
            qualifies = not (first_gain and gain > 1) or reference_time-elapsed >= MULTI_TICK_GAIN
            if qualifies and elapsed < best:
                best = elapsed
                for ext in (".tas", ".csv"):
                    best_path.with_suffix(ext).write_bytes(attempt.with_suffix(ext).read_bytes())
            if width == args.width or (qualifies and elapsed < reference_time):
                break
            depth = re.search(r"profondità: (\d+)/(\d+)", result.stderr)
            if depth and int(depth[1]) < .9*int(depth[2]):
                break
        if first_gain and best < reference_time:
            break
    return best, best_path, messages


def search(args, root):
    source_csv, source_tas = args.csv, args.tas
    best, start_tick = clock(source_csv)
    reference_time = best
    output = Path(args.output)
    export = False
    with ProcessPoolExecutor(max_workers=args.jobs) as workers:
        for phase in range(args.passes):
            states = read_sector(source_csv)
            if args.auto_sectors:
                windows = automatic_windows(states, start_tick, args.auto_sectors, args.span, phase)
            else:
                windows = [(args.start, min(args.end, len(states)-2))]
            print(f"Passata {phase+1} · {len(windows)} settori da provare", flush=True)
            pending = []
            for index, (start, end) in enumerate(windows):
                directory = root / f"{phase}-{index}"
                directory.mkdir()
                parameters = (args, source_csv, source_tas, start, end, directory)
                result = workers.submit(search_window, *parameters) if args.jobs > 1 else None
                pending.append((start, end, result, parameters))
            improved = False
            for start, end, result, parameters in pending:
                elapsed, path, messages = result.result() if result else search_window(*parameters)
                print(f"Passata {phase+1} · settore {start}–{end}", *messages, sep="\n", flush=True)
                if elapsed < best or (not export and elapsed == best):
                    improved |= elapsed < best
                    best = elapsed
                    source_csv, source_tas = path.with_suffix(".csv"), path.with_suffix(".tas")
                    _, start_tick = clock(source_csv)
                    for src, ext in ((source_csv, ".csv"), (source_tas, ".tas")):
                        Path(str(output)+ext).write_bytes(src.read_bytes())
                    export = True
            if improved:
                print(f"Miglior giro verificato: {best*DT:.3f} s", flush=True)
    if not export:
        print("Nessuna proposta continua trovata. Usa il replay di riferimento.")
    elif best >= reference_time:
        print("Nessun miglioramento sul replay di riferimento.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--map", default="corkscrew.map", type=Path)
    parser.add_argument("--course", default="corkscrew-short.course", type=Path)
    parser.add_argument("--csv", default="corkscrew-short.csv", type=Path)
    parser.add_argument("--tas", default="corkscrew-short.tas", type=Path)
    parser.add_argument("--engine", default="./raceline-control", type=Path)
    parser.add_argument("--output", default="controllo-risultato")
    parser.add_argument("--start", type=int, default=590)
    parser.add_argument("--end", type=int, default=760)
    parser.add_argument("--save-ticks", type=int, nargs="+", default=[5, 3, 2, 1])
    parser.add_argument("--width", type=int, default=2400)
    parser.add_argument("--rejoin-ticks", type=int, default=2000,
                        help="Tick di raccordo ricalcolati col motore discreto")
    parser.add_argument("--senza-collisioni", action="store_true",
                        help="Scarta input con collisioni durante la ricostruzione")
    parser.add_argument("--raccordo-flessibile", action="store_true",
                        help="Lascia margine allo stato in uscita dal settore")
    parser.add_argument("--margine-raccordo", type=float, default=1.,
                        help="Moltiplicatore dei limiti del raccordo flessibile")
    parser.add_argument("--spostamento", type=float, default=0.,
                        help="Spostamento laterale preferito dal solver, in blocchi")
    parser.add_argument("--contact-mode", action="store_true",
                        help="Nel modello continuo conserva i contatti del replay nel settore")
    parser.add_argument("--auto-sectors", type=int, default=0, metavar="N",
                        help="Distribuisce N settori sul giro senza indicare start/end")
    parser.add_argument("--span", type=int, default=240, help="Lunghezza dei settori automatici")
    parser.add_argument("--passes", type=int, default=1, help="Passate dal miglior giro raggiunto")
    parser.add_argument("--jobs", type=int, default=1, help="Settori da provare in parallelo")
    args = parser.parse_args()
    if not -3 <= args.spostamento <= 3:
        parser.error("Lo spostamento preferito deve essere compreso tra -3 e 3 blocchi.")
    if not .25 <= args.margine_raccordo <= 3:
        parser.error("Il margine del raccordo deve essere compreso tra 0,25 e 3.")
    if args.senza_collisioni and args.contact_mode:
        parser.error("Il filtro senza collisioni e il modello dei contatti sono incompatibili.")
    if args.width < 1 or args.rejoin_ticks < 0 or min(args.save_ticks) < 1:
        parser.error("Larghezza e tick da recuperare devono essere positivi.")
    if args.auto_sectors < 0 or args.span < 3 or args.passes < 1 or args.jobs < 1:
        parser.error("Parametri della ricerca automatica fuori intervallo.")
    if not args.auto_sectors and not (0 <= args.start < args.end < len(read_sector(args.csv))-2
                                     and max(args.save_ticks) < args.end-args.start-1):
        parser.error("Il settore deve stare prima dell'arrivo e lasciare almeno due tick.")
    output_paths = {Path(args.output+ext).resolve() for ext in (".csv", ".tas")}
    if output_paths & {args.csv.resolve(), args.tas.resolve()}:
        parser.error("Scegli un nome di output diverso dai file di riferimento.")
    try:
        if args.senza_collisioni:
            with args.csv.open(newline="") as stream:
                rows = csv.DictReader(stream)
                if "collisions" not in (rows.fieldnames or []):
                    raise ValueError("Il CSV di riferimento deve includere la colonna collisions.")
                if any(int(row["collisions"]) for row in rows):
                    raise ValueError("Per la ricerca senza collisioni, carica un giro pulito come riferimento.")
        with tempfile.TemporaryDirectory() as tmp:
            search(args, Path(tmp))
    except subprocess.CalledProcessError as error:
        parser.exit(2, f"Errore del motore: {error.stderr.strip()}\n")
    except (OSError, ValueError) as error:
        parser.exit(2, f"{error}\n")


if __name__ == "__main__":
    main()
