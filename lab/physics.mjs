export const HULL = .6875;
export const TICK = 50;
export const ACTIONS = ["W", "WA", "WD", "", "A", "D", "S", "SA", "SD", "WS", "WSA", "WSD"];

export function readMap(text) {
    const [header, ...rows] = text.trim().split(/\r?\n/);
    const fields = header.trim().split(/\s+/);
    const [x, z, width, depth] = fields.map(Number);
    if (fields.length !== 4 || ![x, z, width, depth].every(Number.isSafeInteger) || Math.abs(x) >= 30e6 ||
        Math.abs(z) >= 30e6 || width < 1 || depth < 1 || width > 1600 || depth > 1600 || width*depth > 1_500_000 ||
        rows.length !== 2 * depth || rows.some((r, i) =>
            r.length !== width || !(i < depth ? /^[BIG.]+$/ : /^[#.]+$/).test(r))) {
        throw new Error("Formato della griglia non valido.");
    }
    return {x, z, width, depth, floor: rows.slice(0, depth), walls: rows.slice(depth)};
}

export function readCourse(text) {
    const raw = text.trim().split(/\s+/);
    const tokens = raw.map(Number);
    if (tokens.some(n => !Number.isFinite(n) || Math.abs(n) >= 100e6) || tokens.length < 18 ||
        [9, 13, 16, 17].some(i => !/^[+-]?\d+$/.test(raw[i])))
        throw new Error("Configurazione del tracciato incompleta.");
    const take = n => tokens.splice(0, n);
    const [x, z, yaw, vx, vz, omega] = take(6);
    if ([vx, vz, omega].some(value => Math.abs(value) > 500))
        throw new Error("Velocità iniziale fuori intervallo.");
    const line = () => {
        const [left, right, z, direction] = take(4);
        if (left >= right || Math.abs(direction) !== 1) throw new Error("Linea non valida.");
        return {left, right, z, direction};
    };
    const start = line(), finish = line();
    const [ix, iz, winding, count] = take(4);
    if (!Number.isInteger(winding) || !Number.isInteger(count) || count < 0 || count > 100 ||
        ![0, 1, 2, 4, 5, 6].includes(tokens.length - 3 * count)) {
        throw new Error("Checkpoint non validi.");
    }
    const gates = Array.from({length: count}, () => {
        const [x, z, radius] = take(3);
        if (radius <= 0) throw new Error("Raggio del checkpoint non valido.");
        return {x, z, radius};
    });
    if (tokens.length >= 4 && (tokens[0] > tokens[2] || tokens[1] > tokens[3]))
        throw new Error("Zona skip non valida.");
    const physicsOptions = tokens.length % 4;
    const nativeYaw = physicsOptions ? tokens.at(-physicsOptions) : null;
    const openBoatUtils = physicsOptions === 2;
    if (openBoatUtils && tokens.at(-1) !== 1) throw new Error("Profilo fisico Minecraft non valido.");
    if (nativeYaw !== null && ![0, 90, 180, 270].includes(nativeYaw))
        throw new Error("Offset dello yaw Minecraft non valido.");
    return {spawn: {x, z, yaw, vx, vz, omega}, start, finish, ix, iz, winding, gates, nativeYaw, openBoatUtils};
}

function cell(map, layer, x, z) {
    return map[layer][z - map.z]?.[x - map.x];
}

export function surface(map, p) {
    let count = 0, blue = 0, ground = 0;
    for (let z = Math.floor(p.z - HULL); z < Math.ceil(p.z + HULL); z++)
        for (let x = Math.floor(p.x - HULL); x < Math.ceil(p.x + HULL); x++) {
            const value = cell(map, "floor", x, z);
            if (value === "I" || value === "B" || value === "G") count++;
            if (value === "B") blue++;
            if (value === "G") ground++;
        }
    return count ? (blue * .989 + (count - blue - ground) * .98 + ground * .6) / count : 0;
}

function minecraftSurface(map, p, yaw) {
    const left = Math.floor(p.x-HULL), right = Math.ceil(p.x+HULL)-1;
    const top = Math.floor(p.z-HULL), bottom = Math.ceil(p.z+HULL)-1;
    const swapped = yaw === 90 || yaw === 270;
    const outerSize = swapped ? bottom-top+1 : right-left+1;
    const innerSize = swapped ? right-left+1 : bottom-top+1;
    let sum = 0, count = 0;
    for (let outer = 0; outer < outerSize; ++outer)
        for (let inner = 0; inner < innerSize; ++inner) {
            const a = yaw === 0 || yaw === 270 ? outerSize-1-outer : outer;
            const b = yaw === 0 || yaw === 90 ? innerSize-1-inner : inner;
            const tile = cell(map, "floor", left+(swapped ? b : a), top+(swapped ? a : b));
            if (tile !== "B" && tile !== "I" && tile !== "G") continue;
            sum = Math.fround(sum+Math.fround(tile === "B" ? .989 : tile === "I" ? .98 : .6));
            ++count;
        }
    return {drag: count ? Math.fround(sum/count) : 0, count};
}

export function initial(map, course) {
    const s = {...course.spawn, tick: 0, start: 0, winding: 0, checkpoint: 0,
        collisions: 0, finished: false, fallen: false, startPhase: 0, finishPhase: 0};
    if (!surface(map, s)) throw new Error("Lo spawn è senza supporto.");
    for (let z = Math.floor(s.z - HULL); z < Math.ceil(s.z + HULL); z++)
        for (let x = Math.floor(s.x - HULL); x < Math.ceil(s.x + HULL); x++)
            if (cell(map, "walls", x, z) === "#") throw new Error("Lo spawn tocca un ostacolo.");
    return s;
}

function move(map, state, axis, margin) {
    const speed = axis === "x" ? "vx" : "vz";
    const other = axis === "x" ? state.z : state.x;
    const position = state[axis];
    const displacement = state[speed] * .05;
    if (!displacement) return;
    const goal = position + displacement;
    let end = goal;
    for (let a = Math.floor(Math.min(position, goal) - HULL);
        a < Math.ceil(Math.max(position, goal) + HULL); a++) {
        for (let b = Math.floor(other - HULL); b < Math.ceil(other + HULL); b++) {
            if (cell(map, "walls", axis === "x" ? a : b, axis === "x" ? b : a) !== "#") continue;
            if (displacement > 0 && position + HULL <= a && end + HULL > a)
                end = Math.max(position, a - HULL - margin);
            if (displacement < 0 && position - HULL >= a + 1 && end - HULL < a + 1)
                end = Math.min(position, a + 1 + HULL + margin);
        }
    }
    state[axis] = end;
    if (end !== goal) {
        state[speed] = 0;
        state.collisions++;
    }
}

function crosses(a, b, line) {
    if ((a.z - line.z) * line.direction >= 0 || (b.z - line.z) * line.direction < 0) return false;
    const x = a.x + (b.x - a.x) * (line.z - a.z) / (b.z - a.z);
    return x >= line.left && x <= line.right;
}

function winding(a, b, course) {
    if (a.x !== b.x || a.x <= course.ix) return 0;
    return Number(a.z < course.iz && b.z >= course.iz) -
           Number(b.z < course.iz && a.z >= course.iz);
}

const roundFloat = Math.fround;
const minecraftSine = Float32Array.from({length: 65536},
    (_, index) => Math.sin(index * (2 * Math.PI) / 65536));

function minecraftThrust(state, drag, steering, thrust, yawOffset, count) {
    drag = roundFloat(drag);
    state.omega = roundFloat(roundFloat(state.omega * drag) + steering);
    const yaw = roundFloat(roundFloat(state.yaw + yawOffset) + state.omega);
    state.yaw = yaw - yawOffset;
    const angle = roundFloat(roundFloat(yaw * roundFloat(.017453292)) * roundFloat(10430.378));
    const average = value => {
        const f = roundFloat(value);
        if (!count) return f;
        let sum = 0;
        for (let i = 0; i < count; ++i) sum = roundFloat(sum+f);
        return roundFloat(sum/count);
    };
    const forward = average(.04), small = average(.005);
    const force = thrust === .8 ? forward : thrust === .7 ? roundFloat(forward-small)
        : thrust === .1 ? small : thrust === -.1 ? -small : 0;
    const nativeX = roundFloat(minecraftSine[Math.trunc(-angle) & 65535] * force);
    const nativeZ = roundFloat(minecraftSine[Math.trunc(roundFloat(angle + 16384)) & 65535] * force);
    const x = [-nativeX, -nativeZ, nativeX, nativeZ][yawOffset / 90];
    const z = [-nativeZ, nativeX, nativeZ, -nativeX][yawOffset / 90];
    state.vx = drag * state.vx + x * 20;
    state.vz = drag * state.vz + z * 20;
}

export function elapsedTicks(state) {
    return state.start ? state.tick - state.start +
        (state.finished ? state.finishPhase : 1) - state.startPhase : 0;
}

export function step(map, course, state, action) {
    const s = {...state};
    const {drag, count} = course.openBoatUtils ? minecraftSurface(map, s, course.nativeYaw)
        : {drag: surface(map, s), count: 0};
    if (!drag || s.fallen || s.finished) return s;
    const keys = ACTIONS[action];
    const steering = Number(keys.includes("D")) - Number(keys.includes("A"));
    const thrust = keys.includes("W") ? (keys.includes("S") ? .7 : .8)
        : keys.includes("S") ? -.1 : steering ? .1 : 0;
    const native = course.nativeYaw != null;
    if (native) {
        minecraftThrust(s, drag, steering, thrust, course.nativeYaw, count);
    } else {
        s.omega = drag * s.omega + steering;
        s.yaw += s.omega;
        const heading = s.yaw * .017453292519943295;
        s.vx = drag * s.vx + Math.sin(heading) * thrust;
        s.vz = drag * s.vz - Math.cos(heading) * thrust;
    }
    const first = Math.abs(s.vx) >= Math.abs(s.vz) ? "x" : "z";
    const margin = native ? 0 : 1e-6;
    move(map, s, first, margin);
    const corner = {x: s.x, z: s.z};
    s.corner = corner;
    move(map, s, first === "x" ? "z" : "x", margin);
    s.tick++;
    if (!surface(map, s)) {
        s.fallen = true;
        return s;
    }
    let previous = {x: state.x, z: state.z};
    for (const next of [corner, s]) {
        const segmentStart = previous.z;
        if (!s.start && crosses(previous, next, course.start)) {
            s.start = s.tick;
            s.startPhase = (course.start.z - segmentStart) / (next.z - segmentStart);
            previous = {x: previous.x, z: course.start.z};
        }
        if (s.start) {
            if (crosses(previous, next, course.finish)) {
                const finish = {x: next.x, z: course.finish.z};
                s.winding += winding(previous, finish, course);
                if ((!course.winding || s.winding === course.winding) && s.checkpoint === course.gates.length) {
                    s.finished = true;
                    s.finishPhase = (course.finish.z - segmentStart) / (next.z - segmentStart);
                    break;
                }
                previous = finish;
            }
            s.winding += winding(previous, next, course);
        }
        previous = next;
    }
    const gate = course.gates[s.checkpoint];
    if (s.start && !s.finished && gate && Math.hypot(s.x - gate.x, s.z - gate.z) <= gate.radius)
        s.checkpoint++;
    return s;
}

export function replay(map, course, actions) {
    const frames = [initial(map, course)];
    for (const action of actions) {
        if (frames.at(-1).finished || frames.at(-1).fallen) break;
        frames.push(step(map, course, frames.at(-1), action));
    }
    return frames;
}

export function actionId(keys) {
    const has = key => keys.has(key);
    const turn = has("A") === has("D") ? "" : has("A") ? "A" : "D";
    return ACTIONS.indexOf((has("W") ? "W" : "") + (has("S") ? "S" : "") + turn);
}

// Positive-area coverage. For an axis sweep the area is piecewise linear,
// so its minimum is at an endpoint or a hull-edge/block-edge crossing.
export function supportArea(map, p) {
    let area = 0;
    for (let z = Math.floor(p.z-HULL); z < Math.ceil(p.z+HULL); z++) {
        for (let x = Math.floor(p.x-HULL); x < Math.ceil(p.x+HULL); x++) {
            if (!["B", "I", "G"].includes(cell(map, "floor", x, z))) continue;
            area += (Math.min(x+1,p.x+HULL)-Math.max(x,p.x-HULL)) *
                (Math.min(z+1,p.z+HULL)-Math.max(z,p.z-HULL));
        }
    }
    return area;
}

function sweepLosesSupport(map, from, to) {
    const axis = from.x === to.x ? "z" : "x";
    const lo = Math.min(from[axis],to[axis]), hi = Math.max(from[axis],to[axis]);
    if (lo === hi) return false;
    for (let edge=Math.floor(lo-HULL); edge<=Math.ceil(hi+HULL); edge++) {
        for (const position of [edge-HULL,edge+HULL]) {
            if (lo < position && position < hi &&
                supportArea(map,{...from,[axis]:position}) === 0) return true;
        }
    }
    return false;
}

export function inspectSupport(map, frames) {
    let minimum = Infinity, weakestTick = 0;
    const unsupported = [], between = [];
    for (let i=0; i<frames.length; i++) {
        const p=frames[i], area=supportArea(map,p);
        if (area<minimum) { minimum=area; weakestTick=i; }
        if (area===0) unsupported.push(i);
        if (i>0 && p.corner && (!supportArea(map,p.corner) ||
            sweepLosesSupport(map,frames[i-1],p.corner) || sweepLosesSupport(map,p.corner,p)))
            between.push(i);
    }
    return {minimum,weakestTick,unsupported,between};
}
