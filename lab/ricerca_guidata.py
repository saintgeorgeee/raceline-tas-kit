"""Find and combine alternate sectors, then reconstruct and verify their inputs."""
from __future__ import annotations

import argparse
from concurrent.futures import FIRST_COMPLETED, ProcessPoolExecutor, wait
import csv
from dataclasses import dataclass, replace
from hashlib import blake2b
import json
import math
import multiprocessing
import os
from pathlib import Path
import random
import shutil
import subprocess
import tempfile
import time

DT = .05
HULL = .6875
STATE_FIELDS = ("x", "z", "vx", "vz", "yaw", "omega")


@dataclass
class Lap:
    path: Path
    states: list
    start: int
    start_phase: float
    elapsed: float
    collisions: int

    @classmethod
    def read(cls, path):
        with path.with_suffix(".csv").open(newline="") as stream:
            rows = list(csv.DictReader(stream))
        last = rows[-1]
        if last["finished"] != "1":
            raise ValueError("La ricostruzione richiede un giro completo.")
        start = int(last["start"])
        phase = float(last["startPhase"])
        return cls(path, [tuple(float(row[key]) for key in STATE_FIELDS) for row in rows],
                   start, phase, int(last["tick"])-start+float(last["finishPhase"])-phase,
                   int(last["collisions"]))

    @property
    def rank(self):
        return self.elapsed, len(self.states), self.collisions


@dataclass(frozen=True)
class Plan:
    front: Path
    begin: int
    turns: tuple
    gain: int
    weight: float = .65
    back: Path | None = None
    split: int = 0
    finish: bool = False
    trials: int = 0
    rediscover: bool = False
    sweep: bool = False
    finish_weight: float = 24.
    spatial: bool = False
    steering: bool = False
    focus: int = -1
    exact_join: bool = False
    window: tuple = ()
    alternate: bool = False

    @property
    def method(self):
        if self.steering:
            return "tempi di sterzata"
        if self.trials:
            return "affinamento"
        if self.rediscover:
            return "esplorazione dal settore"
        if self.sweep:
            return "finestre promettenti" if self.focus >= 0 else "serie di settori"
        if self.finish:
            return "traguardo"
        if self.exact_join:
            return "raccordo diretto"
        if self.back:
            return "raccordo"
        if self.alternate:
            return "riparazione di una linea alternativa"
        if self.window:
            return "settore misurato"
        if self.spatial:
            return "velocità nella curva"
        if self.gain >= 2:
            return "più tick"
        return "linea" if any(bias for _, bias in self.turns) else "ritmo"


class Feedback:
    def __init__(self, path):
        self.path = path
        self.stats = json.loads(path.read_text()) if path.exists() else {}

    def score(self, plan, length):
        count, average = self.stats.get(self.key(plan, length), (0, 0.))
        return average + .18/math.sqrt(1+count)

    @staticmethod
    def key(plan, length):
        return f"{plan.method}-{min(4, 5*plan.begin//length)}"

    def observe(self, plan, length, source, target, candidate, seconds, windows):
        key = self.key(plan, length)
        count, average = self.stats.get(key, (0, 0.))
        gain = 0.
        if candidate:
            gain = max(0., source.elapsed-candidate.elapsed)
            gap = max(0., candidate.elapsed-target.elapsed)
            gain = min(4., gain)/(1.+gap/2.+seconds/8.)
            if candidate.elapsed < target.elapsed:
                gain += min(2., target.elapsed-candidate.elapsed)
        self.stats[key] = [count+1, .68*average+.32*gain]
        for sector, improvement in windows:
            window = f"finestra-{sector}"
            attempts, previous = self.stats.get(window, (0, 0.))
            self.stats[window] = [attempts+1, .76*previous+.24*min(3., improvement)]
        pending = self.path.with_suffix(".tmp")
        pending.write_text(json.dumps(self.stats))
        pending.replace(self.path)

    def promising_window(self):
        scores = [(self.stats.get(f"finestra-{i}", (0, 0.))[1], i) for i in range(10)]
        score, sector = max(scores)
        return sector if score >= .035 else None


def turn_centers(lap):
    """Rank losses over rolling windows and keep spatially separate turns."""
    speed = [math.hypot(s[2], s[3]) for s in lap.states]
    length = len(speed)-1
    step = max(6, min(24, (length-lap.start)//20))
    separation = max(2*step, (length-lap.start)//9)
    losses = [(speed[tick-step]-speed[tick], tick)
              for tick in range(lap.start+step, length-step)]
    centers = []
    for loss, tick in sorted(losses, reverse=True):
        if loss <= 0:
            break
        end = min(length, tick+step+1)
        center = min(range(tick, end), key=speed.__getitem__)
        if all(abs(center-other) >= separation for other in centers):
            centers.append(center)
        if len(centers) == 3:
            break
    return centers or [(lap.start+length)//2]


def sample(states, time):
    end = len(states)-1
    if time >= end:
        x, z, vx, vz, yaw, omega = states[-1]
        return x+(time-end)*DT*vx, z+(time-end)*DT*vz, vx, vz, yaw, omega
    lower = int(time)
    phase = time-lower
    return tuple(a+(b-a)*phase for a, b in zip(states[lower], states[lower+1]))


def ease(t):
    t = max(0., min(1., t))
    return t*t*(3.-2.*t)


def crossing(lap, state, tick, radius=12):
    x, z, vx, vz = state[:4]
    lo, hi = max(0, tick-radius), min(len(lap.states), tick+radius+1)
    distances = [(s[0]-x)*vx+(s[1]-z)*vz for s in lap.states[lo:hi]]
    hits = []
    gate_radius = max(3., min(16., math.hypot(vx, vz)*.24))
    for i, (a, b) in enumerate(zip(distances, distances[1:])):
        if a <= 0 < b:
            time = lo+i-a/(b-a)
            px, pz = sample(lap.states, time)[:2]
            if math.hypot(px-x, pz-z) <= gate_radius:
                hits.append(time)
    return hits[0] if len(hits) == 1 else None


class SectorArchive:
    """Keep the winners of distinct spatial splits for the lifetime of the search."""
    def __init__(self, folder):
        self.folder = folder

    def laps(self):
        return [Lap.read(path/"lap") for path in sorted(self.folder.glob("lap-*"))]

    def add(self, lap):
        replay = lap.path.with_suffix(".tas").read_bytes()
        identifier = blake2b(replay, digest_size=12).hexdigest()
        destination = self.folder/f"lap-{identifier}"
        if destination.exists():
            return
        anchor_path = self.folder/"anchor"
        anchor = Lap.read(anchor_path) if anchor_path.with_suffix(".csv").exists() else lap
        self.folder.mkdir(parents=True, exist_ok=True)
        if anchor is lap:
            shutil.copyfile(lap.path.with_suffix(".csv"), anchor_path.with_suffix(".csv"))
        entries = self.laps()+[lap]
        ranked = sorted(entries, key=lambda item: item.rank)
        keep = {item.path for item in ranked[:2]}
        clean = next((item for item in ranked if not item.collisions), None)
        if clean:
            keep.add(clean.path)
        span = len(anchor.states)-1-anchor.start
        gates = [anchor.start+span*i//8 for i in range(1, 8)] if span >= 32 else []
        if gates:
            split_times = []
            for item in entries:
                start = item.start+item.start_phase
                times = [crossing(item, anchor.states[tick],
                                  round(start+(tick-anchor.start)*item.elapsed/anchor.elapsed), 26)
                         for tick in gates]
                split_times.append([0., *(value-start if value is not None else None
                                           for value in times), item.elapsed])
            for sector in range(len(gates)+1):
                usable = [(times[sector+1]-times[sector], item.rank, item.path)
                          for times, item in zip(split_times, entries)
                          if times[sector] is not None and times[sector+1] is not None
                          and times[sector+1] > times[sector]]
                if usable:
                    keep.add(min(usable)[2])
        if lap.path in keep:
            with tempfile.TemporaryDirectory(dir=self.folder, prefix="incoming-") as temporary:
                staging = Path(temporary)/"entry"
                staging.mkdir()
                (staging/"lap.tas").write_bytes(replay)
                shutil.copyfile(lap.path.with_suffix(".csv"), staging/"lap.csv")
                staging.rename(destination)
        for entry in entries[:-1]:
            if entry.path not in keep:
                shutil.rmtree(entry.path.parent)


def splice_guide(front, back, plan):
    width = min(35, max(5, (len(front.states)-1)//12))
    join = crossing(back, front.states[plan.split], plan.split)
    if join is None:
        return None
    target = []
    for tick in range(plan.begin, len(front.states)+5):
        phase = max(0., min(1., (tick-plan.split+width)/(2*width)))
        blend = ease(phase)
        slope = 3.*phase*(1.-phase)/width
        advance = .45*plan.gain
        a = sample(front.states, tick)
        b = sample(back.states, max(0., tick+join-plan.split+advance*blend))
        x, z, vx, vz, yaw, omega = (x+blend*(y-x) for x, y in zip(a, b))
        # Match velocity to the moving interpolation between the two lines.
        vx += slope*((b[0]-a[0])/DT + blend*advance*b[2])
        vz += slope*((b[1]-a[1])/DT + blend*advance*b[3])
        omega += slope*((b[4]-a[4]) + blend*advance*b[5])
        target.append((x, z, vx, vz, yaw, omega))
    target[0] = front.states[plan.begin]
    return target


class IceGrid:
    def __init__(self, path):
        header, *self.rows = path.read_text().splitlines()
        self.x, self.z, self.width, self.depth = map(int, header.split())

    def permits(self, x, z):
        left, right = math.floor(x-HULL)-self.x, math.ceil(x+HULL)-self.x
        top, bottom = math.floor(z-HULL)-self.z, math.ceil(z+HULL)-self.z
        if not (0 <= left < right <= self.width and 0 <= top < bottom <= self.depth):
            return False
        has_ice = False
        for row in range(top, bottom):
            floor = self.rows[row][left:right]
            if "G" in floor or "#" in self.rows[row+self.depth][left:right]:
                return False
            has_ice |= "B" in floor or "I" in floor
        return has_ice


def retimed_guide(front, plan, map_path):
    grid = IceGrid(map_path)
    target, shifts = [], []
    radius = max(12, min(110, len(front.states)//13))
    entry_tick, exit_tick = (plan.window if plan.window else
        (plan.begin, min(len(front.states)-2, plan.turns[-1][0]+radius)))
    for tick in range(plan.begin, len(front.states)-plan.gain+5):
        blend = ease((tick-entry_tick)/max(1, exit_tick-entry_tick-(plan.gain if plan.window else 0)))
        state = sample(front.states, tick+plan.gain*blend)
        target.append(state)
        x, z, vx, vz = state[:4]
        speed = math.hypot(vx, vz)
        bias = sum(amount*max(0., 1-((tick-center)/radius)**2)**2
                   for center, amount in plan.turns)
        dx, dz = 0., 0.
        if speed > 1 and bias and tick > plan.begin:
            for scale in (1., .75, .5, .25):
                offset = scale*bias
                px, pz = -vz*offset/speed, vx*offset/speed
                if grid.permits(x+px, z+pz):
                    dx, dz = px, pz
                    break
        shifts.append((dx, dz))
    for index in range(1, len(target)-1):
        x, z, vx, vz, yaw, omega = target[index]
        dx, dz = shifts[index]
        ax, az = shifts[index-1]
        bx, bz = shifts[index+1]
        target[index] = x+dx, z+dz, vx+(bx-ax)/(2*DT), vz+(bz-az)/(2*DT), yaw, omega
    return target


def continuous_guide(front, plan, map_path, course_path):
    if len(front.states)-plan.begin > 2300:
        return None
    try:
        from controllo import Grid, np, solve
    except ImportError:
        return None
    states = np.array(front.states[plan.begin:])
    states[:, 4:] *= math.pi/180
    finish = tuple(map(float, course_path.read_text().split()[10:14]))
    radius = max(12, min(110, len(front.states)//13))
    biases = [(center-plan.begin, radius, amount) for center, amount in plan.turns if amount]
    rhythm_window = tuple(tick-plan.begin for tick in plan.window)
    result = solve(states, Grid(map_path), len(states)-1-plan.gain,
                   contact_mode=bool(front.collisions and not plan.gain), finish=finish,
                   turn_biases=biases, finish_weight=plan.finish_weight, rhythm_window=rhythm_window)
    if result is None:
        return None
    trace, _ = result
    return [*trace, *(sample(trace, len(trace)-1+n) for n in range(1, 6))]


def reconstruct(task):
    plan, engine, map_path, course, root, width, seed, probe = task
    front = Lap.read(plan.front)
    env = os.environ.copy()
    if not front.collisions:
        env["RACE_CLEAN"] = "1"
    if probe:
        env["RACE_PROBE"] = probe
    if plan.exact_join:
        env["RACE_JOIN"] = str(plan.back.with_suffix(".tas"))
        subprocess.run([str(engine), str(map_path), str(course), str(root),
                        "0", "1", "1", "0", str(seed), str(front.path.with_suffix(".tas"))],
                       env=env, check=True, stdout=subprocess.DEVNULL)
        return Lap.read(root)
    if plan.trials:
        env["RACE_CHECKPOINT"] = str(root.with_suffix(".progress"))
        if plan.steering:
            env["RACE_SHIFT_STEERING"] = "1"
        subprocess.run([str(engine), str(map_path), str(course), str(root),
                        "0", "1", "1", str(plan.trials), str(seed),
                        str(front.path.with_suffix(".tas"))],
                       env=env, check=True, stdout=subprocess.DEVNULL)
        return Lap.read(root)
    if plan.rediscover or plan.sweep:
        horizon = len(front.states)+120
        if plan.rediscover:
            env.update(RACE_PREFIX=str(plan.begin), RACE_UNPRUNED="1", RACE_DIVERSE="1",
                       RACE_EXITS="1", RACE_BLEND="1", RACE_FRESH_MIX="1",
                       RACE_CLEARANCE=".023", RACE_LOOKAHEAD=str(.35+.1*(seed%4)/3),
                       RACE_MOMENTUM=".13", RACE_ICE_BIAS="22", RACE_GAIN_LIMIT="48",
                       RACE_VARIATION=".05")
            env["RACE_CANDIDATE"] = str(root.with_suffix(".alternate"))
            width = max(1, min(width, 5500))
            chunk = 3+seed%2
        else:
            env["RACE_SWEEP"] = str(seed % 10)
            env["RACE_SWEEP_REPORT"] = str(root.with_suffix(".windows"))
            env["RACE_CHECKPOINT"] = str(root.with_suffix(".progress"))
            if plan.focus >= 0:
                env["RACE_SWEEP_FOCUS"] = str(plan.focus)
            width = max(1, min(width, 3000 if plan.focus >= 0 else 1800))
            chunk = 1
        subprocess.run([str(engine), str(map_path), str(course), str(root),
                        str(width), str(chunk), str(horizon), "0", str(seed),
                        str(front.path.with_suffix(".tas"))],
                       env=env, check=True, stdout=subprocess.DEVNULL)
        alternate = root.with_suffix(".alternate")
        alternate_csv = Path(str(alternate)+".csv")
        if alternate_csv.exists():
            stem = root.with_name(root.name+"-alternate")
            for suffix in (".tas", ".csv"):
                Path(str(alternate)+suffix).replace(stem.with_suffix(suffix))
            return Lap.read(stem)
        return Lap.read(root)
    if plan.back:
        target = splice_guide(front, Lap.read(plan.back), plan)
        if target is None:
            return None
        mode = "Raccordo tra due traiettorie"
    elif plan.finish:
        target = [*front.states[plan.begin:],
                  *(sample(front.states, len(front.states)-1+n) for n in range(1, 6))]
        mode = "Traiettoria verso il traguardo"
    else:
        target = continuous_guide(front, plan, map_path, course)
        mode = "Guida continua"
        if target is None:
            target = retimed_guide(front, plan, map_path)
            mode = "Guida geometrica"
    with root.with_suffix(".trace").open("w") as stream:
        print(plan.begin, -1, len(target)-1, file=stream)
        for state in target:
            print(*state, file=stream)
    print(f"{mode} dal tick {plan.begin} · obiettivo {plan.gain} tick", flush=True)
    env.update(RACE_TRACE=str(root.with_suffix(".trace")),
               RACE_TRACE_PROGRESS=str(plan.weight), RACE_ALLOW_SLOWER="1")
    if plan.finish:
        env["RACE_TRACE_FINISH"] = "1"
    if plan.spatial:
        env["RACE_TRACE_SPATIAL"] = "1"
    subprocess.run([str(engine), str(map_path), str(course), str(root),
                    str(width), "1", "1", "0", str(seed), str(front.path.with_suffix(".tas"))],
                   env=env, check=True, stdout=subprocess.DEVNULL)
    return Lap.read(root)


def timed_trial(task):
    start = time.monotonic()
    result = reconstruct(task)
    windows = []
    report = task[4].with_suffix(".windows")
    if report.exists():
        for row in report.read_text().splitlines():
            sector, gain = row.split()
            windows.append((int(sector), float(gain)))
    return result, time.monotonic()-start, windows


def publish(lap, checkpoint):
    target = checkpoint.with_name(checkpoint.name+".tmp")
    target.write_bytes(lap.path.with_suffix(".tas").read_bytes())
    for attempt in range(21 if os.name == "nt" else 1):
        try:
            target.replace(checkpoint)
            return
        except PermissionError:
            if os.name != "nt" or attempt == 20:
                raise
            time.sleep(.01)


def initial_plans(lap, seed, cycle):
    rng = random.Random(seed)
    centers = turn_centers(lap)
    variation = (0., -.16, .19, -.26, .30)[cycle % 5]
    lead = max(18, round(min(175, len(lap.states)*.11)*(1+variation)))
    pressure = (.65, .75, .55, .85, .7)[cycle % 5]
    bias = rng.choice((-2.2, 2.2))
    plans = []
    for index, center in enumerate(centers):
        begin = max(lap.start, center-lead)
        plans.extend((Plan(lap.path, begin, ((center, 0.),), 0, pressure),
                      Plan(lap.path, max(lap.start, begin-lead//4),
                           ((center, bias if index % 2 else -bias),), 1, .8)))
    first = 0 if len(lap.states) <= 2300 else max(0, min(centers)-lead)
    turns = tuple((center, bias*(-1)**i) for i, center in enumerate(sorted(centers)))
    plans.append(Plan(lap.path, first, turns, 0))
    return plans


def join_plans(laps, baseline):
    """Estimate which prefixes and exits gain time relative to a common trace."""
    proposals = []
    length = len(baseline.states)-1
    margin = max(20, length//20)
    splits = {min(length-margin, center+margin) for center in turn_centers(baseline)}
    splits.update(baseline.start+(length-baseline.start)*i//8 for i in range(1, 8))
    for split in sorted(splits):
        if not 12 < split < length-10:
            continue
        arrivals = [(lap, crossing(lap, baseline.states[split], split, 24)) for lap in laps]
        arrivals = [(lap, at) for lap, at in arrivals if at is not None]
        if len(arrivals) < 2:
            continue
        front, at = min(arrivals, key=lambda item: item[1]-item[0].start-item[0].start_phase)
        back, back_at = min((item for item in arrivals if item[0] is not front),
                      key=lambda item: item[0].elapsed-(item[1]-item[0].start-item[0].start_phase))
        front_split = min(len(front.states)-8, round(at))
        begin = max(0, front_split-max(55, margin))
        estimate = at-front.start-front.start_phase+back.elapsed-back_at+back.start+back.start_phase
        proposals.append((estimate, Plan(front.path, begin, (), 1, .9, back.path, front_split)))
    plans = []
    for _, plan in sorted(proposals, key=lambda item: item[0]):
        if all(abs(plan.split-other.split) >= margin for other in plans):
            plans.append(plan)
        if len(plans) == 3:
            break
    return plans


def measured_plans(lap, peers):
    """Find a spatial split where a verified alternative is already faster."""
    span = len(lap.states)-1-lap.start
    if span < 90:
        return []
    gates = [lap.start+span*i//10 for i in range(1,10)]
    gains = [0.]*(len(gates)-1)
    for peer in peers:
        if peer.path == lap.path:
            continue
        times = [crossing(peer,lap.states[tick],tick,24) for tick in gates]
        for i, (first,last) in enumerate(zip(times,times[1:])):
            if first is None or last is None or last <= first:
                continue
            gains[i] = max(gains[i], gates[i+1]-gates[i]-(last-first))
    plans = []
    for index in sorted(range(len(gains)),key=gains.__getitem__,reverse=True):
        if gains[index] < .18:
            break
        first, last = gates[index:index+2]
        start = max(0, first-min(115,span//8))
        center = (first+last)//2
        plans.append(Plan(lap.path,start,((center,0.),),
                          max(1,min(3,round(gains[index]))),.8,
                          spatial=True,window=(first,last)))
        if len(plans) == 2:
            break
    return plans


def repair_plans(lap, peers):
    span = len(lap.states)-1-lap.start
    if span < 100:
        return []
    gates = [lap.start+span*i//8 for i in range(1,8)]
    start = lap.start+lap.start_phase
    times = [start,*gates,start+lap.elapsed]
    offers = []
    for peer in peers:
        gap = peer.elapsed-lap.elapsed
        if peer.path == lap.path or not 0 <= gap <= 8:
            continue
        before = peer.start+peer.start_phase
        crossings = [crossing(peer,lap.states[tick],tick,24) for tick in gates]
        if any(tick is None for tick in crossings):
            continue
        peer_times = [before,*crossings,before+peer.elapsed]
        deficits = [(b-a)-(d-c) for a,b,c,d in zip(
            peer_times,peer_times[1:],times,times[1:])]
        sector = max(range(len(deficits)),key=deficits.__getitem__)
        loss = deficits[sector]
        if loss < .5 or loss-gap < .10:
            continue
        first,last = map(round,peer_times[sector:sector+2])
        if last-first < 24:
            continue
        begin = max(0,first-min(100,span//9))
        center = (first+last)//2
        plan = Plan(peer.path,begin,((center,0.),),max(1,min(4,round(loss))),
                    .75,spatial=True,window=(first,last),alternate=True)
        offers.append((loss-gap,plan))
    return [plan for _,plan in sorted(offers,key=lambda item:item[0],reverse=True)[:2]]


def choose_plans(plans, feedback, length, capacity):
    ranked = sorted(dict.fromkeys(plans), key=lambda plan: feedback.score(plan, length), reverse=True)
    # Give each method a first try before filling the rest of the workers.
    selected = list({plan.method: plan for plan in reversed(ranked)}.values())
    selected.sort(key=lambda plan: feedback.score(plan, length), reverse=True)
    if sum(n for key, (n, _) in feedback.stats.items() if not key.startswith("finestra-")) >= 20:
        measured = next((plan for plan in ranked if plan.window and not plan.alternate), None)
        alternative = next((plan for plan in ranked if plan.alternate), None)
        selected = selected[:max(1, capacity//2)]
        if measured and measured not in selected:
            selected.append(measured)
        if alternative and alternative not in selected:
            selected.append(alternative)
    return (selected+[plan for plan in ranked if plan not in selected])[:capacity]


def faster_plans(lap, cycle):
    span = len(lap.states)-1-lap.start
    lead = max(24, min(270, span//5))
    return [Plan(lap.path, max(0, center-lead), ((center, 0.),),
                 2+(cycle+i)%3, .8)
            for i, center in enumerate(turn_centers(lap)) if center >= lap.start+12]


def broad_plans(lap, cycle):
    centers = turn_centers(lap)
    center = centers[cycle % len(centers)]
    begin = max(0, center-min(175, (len(lap.states)-lap.start)//7))
    return [Plan(lap.path, begin, (), 0, rediscover=True), Plan(lap.path, 0, (), 0, sweep=True)]


def spare_plans(lap, cycle, trials, focus, joins=()):
    center = max(turn_centers(lap))
    begin = max(0, center-125, len(lap.states)-520)
    finish = max(0, len(lap.states)-1-(55 if cycle % 2 else 75))
    plans = [Plan(lap.path, 0, (), 0, sweep=True),
             Plan(lap.path, begin, ((center, 0.),), cycle % 2, .85, spatial=True),
             Plan(lap.path, finish, (), 0, weight=.8, finish=True)]
    if trials:
        plans.append(Plan(lap.path, 0, (), 0, trials=min(100_000, trials), steering=True))
    if focus is not None:
        plans.append(Plan(lap.path, 0, (), 0, sweep=True, focus=focus))
    plans.extend(replace(plan, exact_join=True) for plan in joins[:2])
    return plans


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("engine", type=Path)
    parser.add_argument("map", type=Path)
    parser.add_argument("course", type=Path)
    parser.add_argument("source", type=Path)
    parser.add_argument("checkpoint", type=Path)
    parser.add_argument("width", type=int)
    parser.add_argument("seed", type=int)
    parser.add_argument("--probe")
    parser.add_argument("--trials", type=int, default=0)
    parser.add_argument("--cycle", type=int, default=0)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--clean-route", type=Path)
    parser.add_argument("--from-spawn", action="store_true")
    parser.add_argument("--rolling", action="store_true")
    args = parser.parse_args()
    # The solver and engine inherit the process group used by the Lab's stop control.
    for key in tuple(os.environ):
        if key.startswith("RACE_"):
            os.environ.pop(key)
    os.environ.update(OPENBLAS_NUM_THREADS="1", OMP_NUM_THREADS="1")
    with tempfile.TemporaryDirectory(prefix="guided-", dir=args.checkpoint.parent) as temporary:
        folder = Path(temporary)
        reference = folder/"reference"
        subprocess.run([str(args.engine), str(args.map), str(args.course), str(reference),
                        "0", "1", "1", "0", str(args.seed), str(args.source)],
                       check=True, stdout=subprocess.DEVNULL)
        baseline = best = Lap.read(reference)
        if args.source.resolve() != args.checkpoint.resolve():
            publish(best, args.checkpoint)
        if len(baseline.states)-1-baseline.start < 25:
            return
        storage = SectorArchive(args.archive) if args.archive else None
        feedback = Feedback(args.archive/"feedback.json") if storage else None
        if storage:
            storage.add(baseline)
            copied = folder/"peers"
            shutil.copytree(storage.folder, copied)
            peers = SectorArchive(copied).laps()
        else:
            peers = []
        clean = min((lap for lap in [baseline, *peers] if not lap.collisions),
                    key=lambda lap: lap.rank, default=None)
        if args.clean_route and clean and not args.clean_route.exists():
            publish(clean, args.clean_route)
        seed_replay = reference.with_suffix(".tas").read_bytes()
        archive = [baseline, *(lap for lap in peers if lap.path.with_suffix(".tas").read_bytes() != seed_replay)]
        seen = {lap.path.with_suffix(".tas").read_bytes() for lap in archive}
        index = retries = window_retries = verified_count = 0
        checked = set(seen)

        def accept(candidate):
            nonlocal best, clean
            gain = best.elapsed-candidate.elapsed
            if candidate.rank < best.rank:
                best = candidate
                publish(best, args.checkpoint)
                print(f"Giro verificato {best.elapsed*DT:.6f} s", flush=True)
            if not candidate.collisions and (clean is None or candidate.rank < clean.rank):
                clean = candidate
                if args.clean_route:
                    publish(clean, args.clean_route)
            replay = candidate.path.with_suffix(".tas").read_bytes()
            checked.add(replay)
            if replay not in seen:
                seen.add(replay)
                if storage:
                    storage.add(candidate)
            archive.append(candidate)
            return gain

        def check_intermediate(active):
            nonlocal verified_count
            for _, _, output in active.values():
                progress = output.with_suffix(".progress")
                try:
                    replay = progress.read_bytes()
                except FileNotFoundError:
                    continue
                if replay in checked:
                    continue
                checked.add(replay)
                verified_count += 1
                stem = folder/f"intermediate-{verified_count}"
                snapshot = stem.with_suffix(".input")
                snapshot.write_bytes(replay)
                result = subprocess.run([str(args.engine), str(args.map), str(args.course), str(stem),
                                         "0", "1", "1", "0", "42", str(snapshot)],
                                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                snapshot.unlink()
                if result.returncode == 0:
                    candidate = Lap.read(stem)
                    if candidate.rank < best.rank:
                        accept(candidate)
                    else:
                        for suffix in (".tas", ".csv"):
                            stem.with_suffix(suffix).unlink()
                break

        def evaluate(pool, plans, width_limit):
            nonlocal index, retries, window_retries
            # The beam keeps parent links for each surviving state at every tick.
            length = max(len(lap.states) for lap in archive)
            active = {}
            extra = {}
            next_extra = 0
            pairs = [plan for plan in plans if plan.back]
            measured_from = None
            measured = []

            def submit(plan, limit, probe=None):
                nonlocal index
                width = min(args.width, limit, 14_000_000//(max(length, plan.begin+1)-plan.begin+6))
                output = folder/f"candidate-{index}"
                job = (plan, args.engine, args.map, args.course, output,
                       width, (args.seed+index) % 2**32, probe)
                index += 1
                active[pool.submit(timed_trial, job)] = plan, best, output

            for i, plan in enumerate(plans):
                submit(plan, width_limit, args.probe if i == 0 else None)
            while active:
                ready, _ = wait(active, timeout=.9 if args.rolling else None, return_when=FIRST_COMPLETED)
                if not ready:
                    check_intermediate(active)
                    continue
                future = min(ready, key=lambda task: active[task][2].name)
                plan, target, _ = active.pop(future)
                candidate, seconds, windows = future.result()
                if feedback:
                    origin = next(lap for lap in archive if lap.path == plan.front)
                    feedback.observe(plan, length, origin, target, candidate, seconds, windows)
                if candidate is None:
                    continue
                gain = accept(candidate)
                window_gain = target.elapsed-candidate.elapsed if candidate.rank == best.rank else gain
                if args.rolling and windows and window_gain >= .06 and window_retries < 2:
                    sector = max(windows, key=lambda item: item[1])[0]
                    window_retries += 1
                    print(f"Riprovo la finestra {sector+1} sul giro appena migliorato", flush=True)
                    submit(Plan(best.path, 0, (), 0, sweep=True, focus=sector), min(3500, width_limit))
                if feedback and gain >= .015 and retries < 2 and not (plan.trials or plan.back or plan.sweep or plan.rediscover):
                    retries += 1
                    print(f"Approfondisco {plan.method} dal tick {plan.begin}", flush=True)
                    begin = max(0, min(len(candidate.states)-3, plan.begin-18))
                    submit(replace(plan, front=candidate.path, begin=begin,
                                   weight=min(1.2, plan.weight+.15),
                                   finish_weight=min(48., plan.finish_weight+8) if args.rolling else plan.finish_weight),
                           min(args.width, width_limit*3//2))
                if args.rolling and feedback and next_extra < workers+2 and 0 < len(active) < workers:
                    choices = spare_plans(best, args.cycle+next_extra, args.trials,
                                          feedback.promising_window(), pairs)
                    if best.path != measured_from:
                        measured = measured_plans(best, archive)
                        measured_from = best.path
                    choices += measured
                    choices = [plan for plan in choices if plan not in plans and extra.get(plan.method,0) <
                               (3 if plan.sweep else 2 if plan.trials else 1)]
                    if choices:
                        next_plan = max(choices, key=lambda plan:
                            feedback.score(plan, length)/math.sqrt(1+extra.get(plan.method,0)))
                        extra[next_plan.method] = 1+extra.get(next_plan.method,0)
                        next_extra += 1
                        submit(next_plan, min(4500, width_limit))

        cores = os.cpu_count() or 1
        workers = (max(1, min(7, cores-2)) if args.from_spawn or args.rolling
                   else max(1, min(6, cores//2)) if storage else min(3, cores))
        with ProcessPoolExecutor(max_workers=workers, mp_context=multiprocessing.get_context("spawn")) as pool:
            plans = initial_plans(baseline, args.seed, args.cycle)
            if clean and baseline.collisions:
                clean_plans = initial_plans(clean, args.seed, args.cycle)
                plans = plans[:5]+clean_plans[:3]
            if feedback:
                plans = join_plans(archive, baseline)+plans
                if args.from_spawn:
                    plans.extend(faster_plans(baseline, args.cycle))
                    plans.extend(broad_plans(baseline, args.cycle))
                distance = (45, 75, 105)[args.cycle % 3]
                plans.append(Plan(best.path, max(0, len(best.states)-1-distance), (), 0, finish=True))
                if args.trials:
                    plans.append(Plan(best.path, 0, (), 0, trials=args.trials))
                plans = choose_plans(plans, feedback, len(baseline.states), workers+1)
                if clean and baseline.collisions and len(plans) > 1 and not any(
                        plan.front == clean.path for plan in plans):
                    plans[-1] = clean_plans[0]
            evaluate(pool, plans, 8000)
            distinct = {lap.path.with_suffix(".tas").read_bytes(): lap
                        for lap in sorted(archive, key=lambda lap: lap.path)}
            followup = join_plans(list(distinct.values()), best)
            centers = turn_centers(best)
            gains = (0, 1, 2) if args.cycle % 2 else (0, 1, 1)
            followup.extend(Plan(best.path, max(0, center-min(235, len(best.states)//6)),
                                 ((center, 0.),), gain, .75)
                            for center, gain in zip(centers, gains))
            if feedback:
                distance = (55, 85, 115)[args.cycle % 3]
                followup.insert(0, Plan(best.path, max(0, len(best.states)-1-distance), (), 0,
                                        finish=True))
                if args.trials:
                    followup.append(Plan(best.path, 0, (), 0, trials=args.trials))
                followup.extend(initial_plans(best, args.seed+1, args.cycle+1)[1::2])
                if args.from_spawn:
                    followup.extend(faster_plans(best, args.cycle+1))
                    followup.extend(broad_plans(best, args.cycle+1))
                    peers = list(distinct.values())
                    followup = repair_plans(best, peers)+measured_plans(best, peers)+followup
                    focus = feedback.promising_window()
                    if focus is not None:
                        followup.append(Plan(best.path, 0, (), 0, sweep=True, focus=focus))
                followup = choose_plans(followup, feedback, len(best.states), workers+1)
            evaluate(pool, followup, 12000)
        if args.trials and not feedback:
            output = folder/"refined"
            env = dict(os.environ, RACE_CHECKPOINT=str(folder/"refine-progress.tas"))
            if not best.collisions:
                env["RACE_CLEAN"] = "1"
            if args.probe:
                env["RACE_PROBE"] = args.probe
            subprocess.run([str(args.engine), str(args.map), str(args.course), str(output),
                            "0", "1", "1", str(args.trials), str(args.seed),
                            str(best.path.with_suffix(".tas"))],
                           env=env, check=True, stdout=subprocess.DEVNULL)
            candidate = Lap.read(output)
            if storage:
                storage.add(candidate)
            if args.clean_route and not candidate.collisions and (clean is None or candidate.rank < clean.rank):
                publish(candidate, args.clean_route)
            if candidate.rank < best.rank:
                publish(candidate, args.checkpoint)
                print(f"Giro verificato {candidate.elapsed*DT:.6f} s", flush=True)


if __name__ == "__main__":
    main()
