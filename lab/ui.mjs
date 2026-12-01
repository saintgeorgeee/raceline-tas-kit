import {ACTIONS, HULL, TICK, actionId, elapsedTicks, initial, inspectSupport, readCourse, readMap, replay, step, supportArea} from "/physics.mjs";
import {Spectator, loadAssets, loadCorkScene} from "/spectate.mjs";

const $ = id => document.getElementById(id);
const inputOverlay = $("inputOverlay");
const inputArrows = inputOverlay.querySelectorAll("[data-key]");
const canvas = $("map"), ctx = canvas.getContext("2d");
const pressed = new Map(), sampled = new Set(), changes = [];
const controls = {KeyW: "W", KeyA: "A", KeyS: "S", KeyD: "D",
    ArrowUp: "W", ArrowLeft: "A", ArrowDown: "S", ArrowRight: "D"};
let map, course, mapText, courseText, terrain, bounds, token;
let frames = [], inputs = [], best, result, cursor = 0, mode = "idle";
let tickTime = 0, lastFrame = 0, pending = 0, jobActive = false, orphanJob = false;
const builtins = new Map(), records = new Map();
let trackKey, corkScene, stock, spectator, ibrAssets, view = "chase", decoration;
let watching = false, queuedReplay, revision, dragPoint;
let watchingCandidate = false, probeRevision, latestProbe, candidateQueue, inspected;

const seconds = ticks => (ticks / 20).toFixed(3).replace(".", ",");
const duration = elapsedTicks;
const getText = async path => {
    const response = await fetch(path);
    if (!response.ok) throw new Error("File di avvio non disponibile.");
    return response.text();
};

function status(id, text, error = false) {
    const node = $(id);
    if (node.textContent !== text) node.textContent = text;
    node.classList.toggle("error", error);
}

function parseTas(text) {
    const parts = text.trim().split(/\s+/);
    if (!text.trim() || parts.length > 20000 || parts.some(x => !/^(?:[0-9]|1[01])$/.test(x)))
        throw new Error("Il TAS deve contenere un ID da 0 a 11 per tick.");
    return parts.map(Number);
}

function stop(keepWatch = false) {
    if (!keepWatch) {
        watching = watchingCandidate = false;
        queuedReplay = candidateQueue = null;
    }
    mode = "idle";
    pressed.clear();
    sampled.clear();
    changes.length = 0;
    pending = 0;
}

function loadActions(actions, keepWatch = false, promote = true) {
    stop(keepWatch);
    frames = replay(map, course, actions);
    inputs = actions.slice(0, frames.length - 1);
    cursor = 0;
    if (promote) updateBest(frames, inputs);
    resetAudit();
    render();
}

function updateBest(candidate, actions) {
    const final = candidate.at(-1);
    if (final.finished && (!best || duration(final) < duration(best.frames.at(-1)))) {
        best = {frames: candidate.slice(), actions: actions.slice()};
    }
}

function buildTerrain() {
    terrain = document.createElement("canvas");
    terrain.width = map.width;
    terrain.height = map.depth;
    const painter = terrain.getContext("2d");
    const colors = {"B": "#497e9d", "I": "#28516b", "G": "#727077", "#": "#947d78", ".": "#112635"};
    let x1 = map.width, z1 = map.depth, x2 = 0, z2 = 0;
    painter.fillStyle = colors["."];
    painter.fillRect(0, 0, map.width, map.depth);
    for (let z = 0; z < map.depth; z++) {
        for (let x = 0; x < map.width; x++) {
            const floor = map.floor[z][x], wall = map.walls[z][x];
            if (floor !== ".") {
                x1 = Math.min(x1, x); z1 = Math.min(z1, z);
                x2 = Math.max(x2, x + 1); z2 = Math.max(z2, z + 1);
            }
            if (wall === "." && floor === ".") continue;
            painter.fillStyle = colors[wall === "#" ? "#" : floor];
            painter.fillRect(x, z, 1, 1);
        }
    }
    bounds = {x: (x1 + x2) / 2 + map.x, z: (z1 + z2) / 2 + map.z,
        width: x2 - x1 + 8, depth: z2 - z1 + 8};
}

function setTrack(name, rawMap, rawCourse, actions = [], scene = null) {
    const nextMap = readMap(rawMap), nextCourse = readCourse(rawCourse);
    initial(nextMap, nextCourse);
    mapText = rawMap.trim() + "\n"; courseText = rawCourse;
    map = nextMap; course = nextCourse;
    decoration = scene;
    if (spectator) spectator.setTrack(map, course, decoration);
    $("reference").hidden = actions !== stock?.[2];
    best = null; result = null;
    $("loadResult").hidden = true;
    $("jobProgress").hidden = true;
    status("job", "Pronto");
    $("track").textContent = name;
    buildTerrain();
    loadActions(actions);
}

function paint(s, alpha = 1) {
    if (view !== "map" && spectator) {
        spectator.draw(s, view, frames, inputs, cursor, alpha);
        return;
    }
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const px = Math.round(width * dpr), py = Math.round(height * dpr);
    if (canvas.width !== px || canvas.height !== py) {
        canvas.width = px;
        canvas.height = py;
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#0a1823";
    ctx.fillRect(0, 0, width, height);
    const follow = $("follow").checked;
    const scale = follow ? Math.min(width, height) / 42 :
        Math.min(width / bounds.width, height / bounds.depth);
    const center = follow ? s : bounds;
    const x = n => width / 2 + (n - center.x) * scale;
    const z = n => height / 2 + (n - center.z) * scale;
    ctx.fillStyle = "#b8d5df";
    ctx.font = "700 11px system-ui";
    ctx.fillText("↑ N", 13, 20);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(terrain, x(map.x), z(map.z), map.width * scale, map.depth * scale);

    const drawPath = (path, end, color, weight) => {
        if (end < 1) return;
        ctx.beginPath();
        ctx.moveTo(x(path[0].x), z(path[0].z));
        for (let i = 1; i <= end; i++) ctx.lineTo(x(path[i].x), z(path[i].z));
        ctx.strokeStyle = color;
        ctx.lineWidth = weight;
        ctx.stroke();
    };
    if (best) drawPath(best.frames, best.frames.length - 1, "#8ef5dd88", 1.4);
    drawPath(frames, cursor, mode === "manual" ? "#ffc179" : "#71f2d5", 2.3);
    for (const [line, color] of [[course.start, "#f8f2dc"], [course.finish, "#f8f2dc"]]) {
        ctx.beginPath();
        ctx.moveTo(x(line.left), z(line.z));
        ctx.lineTo(x(line.right), z(line.z));
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.stroke();
    }
    for (const gate of course.gates) {
        ctx.beginPath();
        ctx.arc(x(gate.x), z(gate.z), gate.radius * scale, 0, 2 * Math.PI);
        ctx.strokeStyle = "#f5cc80aa";
        ctx.lineWidth = 1.5;
        ctx.stroke();
    }
    if ($("hitbox").checked) {
        ctx.strokeStyle = "#ffca79";
        ctx.lineWidth = 1.5;
        ctx.strokeRect(x(s.x-HULL),z(s.z-HULL),2*HULL*scale,2*HULL*scale);
    }
    ctx.save();
    ctx.translate(x(s.x), z(s.z));
    ctx.rotate(s.yaw * Math.PI / 180);
    const size = Math.max(6, Math.min(12, .85 * scale));
    ctx.beginPath();
    ctx.moveTo(0, -size);
    ctx.lineTo(size * .68, size * .72);
    ctx.lineTo(0, size * .40);
    ctx.lineTo(-size * .68, size * .72);
    ctx.closePath();
    ctx.fillStyle = s.fallen ? "#ff8c82" : "#ffd589";
    ctx.fill();
    ctx.strokeStyle = "#172b32";
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();
}

function render(drawScene = true) {
    if (!frames.length) return;
    const s = frames[cursor];
    if (!inputOverlay.hidden) {
        const keys = ACTIONS[inputs[cursor - 1]] || "";
        for (const arrow of inputArrows)
            arrow.classList.toggle("active", keys.includes(arrow.dataset.key));
    }
    const last = frames.length - 1;
    $("timeline").max = last;
    $("timeline").value = cursor;
    $("timeline").disabled = !last;
    $("timeline").style.setProperty("--played", `${last ? cursor / last * 100 : 0}%`);
    $("tick").textContent = `${s.tick} / ${last}`;
    $("caption").parentElement.dataset.live = String(mode !== "idle");
    $("timer").firstChild.nodeValue = `${seconds(s.start ? duration(s) : 0)} `;
    $("velocity").textContent = `${Math.hypot(s.vx, s.vz).toFixed(1).replace(".", ",")} b/s`;
    $("hits").textContent = s.collisions;
    $("best").textContent = best ? `${seconds(duration(best.frames.at(-1)))} s` : "—";
    $("caption").textContent = watchingCandidate
        ? (inputs.length ? `Candidato reale · ${inputs.length} tick verificati` : "In attesa di un candidato")
        : watching ? (mode === "play" ?
        "In riproduzione · miglior giro della ricerca" : "In attesa del primo giro completo")
        : mode === "manual" ? "Guida manuale · input registrati"
        : mode === "play" ? "Replay in riproduzione" : "Vista del tracciato";
    $("watch").textContent = watching ? "Ferma replay del miglior giro" : "Guarda miglior giro";
    $("candidate").textContent = watchingCandidate ? "Smetti di seguire" : "Segui candidato";
    if ($("coverage").closest("details").open) {
        const percentage = supportArea(map,s)/(2*HULL)**2*100;
        status("coverage", `Superficie sotto la sagoma: ${percentage.toFixed(3).replace(".", ",")}%`, !percentage);
    }
    status("state", s.fallen ? "Supporto perso"
        : s.finished ? `Giro valido · ${s.tick - s.start} tick`
        : s.start ? "Giro cronometrato" : "Rincorsa", s.fallen);
    $("drive").textContent = mode === "manual" ? "Pausa guida" : cursor > 0 && !s.finished && !s.fallen ? "Guida da qui" : "Guida tu";
    $("play").textContent = mode === "play" ? "Ⅱ Pausa" : "▶ Replay";
    for (const id of ["play", "saveTas", "saveCsv"]) $(id).disabled = !inputs.length;
    if (drawScene) paint(s);
}

function startManual() {
    if (mode === "manual") {
        stop();
    } else {
        const state = frames[cursor];
        if (state.finished || state.fallen) cursor = 0;
        resetAudit();
        frames = frames.slice(0, cursor + 1);
        inputs = inputs.slice(0, cursor);
        stop();
        mode = "manual";
        tickTime = performance.now();
    }
    render();
}

function play() {
    if (mode === "play") {
        stop();
    } else {
        if (cursor >= frames.length - 1) cursor = 0;
        stop();
        mode = "play";
        lastFrame = performance.now();
    }
    render();
}

function switchView(next) {
    if (next !== "map" && !spectator) {
        try {
            spectator = new Spectator($("scene"), ibrAssets);
            spectator.setTrack(map, course, decoration);
            spectator.hitbox($("hitbox").checked);
        } catch (error) {
            console.warn("Vista IBR:", error);
            spectator = null;
            next = "map";
            document.querySelectorAll("[data-view]:not([data-view=map])")
                .forEach(button => { button.disabled = true; button.title = "WebGL non disponibile"; });
        }
    }
    view = next;
    $("scene").hidden = view === "map";
    $("map").hidden = view !== "map";
    $("followLabel").hidden = view !== "map";
    $("cameraReset").hidden = view !== "chase";
    $("cameraHelp").hidden = view === "map";
    $("cameraHelp").textContent = view === "aboard" ? "BoatCam · Q/E ai lati · C indietro" :
        "Trascina per ruotare · Scorri per zoomare · Q/E/C per guardare";
    document.querySelectorAll("[data-view]").forEach(button =>
        button.setAttribute("aria-pressed", String(button.dataset.view === view)));
    render();
}

function resetAudit() {
    inspected = null;
    $("auditSeek").hidden = true;
    status("auditResult", "");
}

function audit() {
    stop();
    inspected = inspectSupport(map, frames);
    const {minimum, weakestTick, unsupported, between} = inspected;
    const area = minimum.toFixed(6).replace(".", ",");
    const gaps = between.length ? ` (movimenti verso i tick ${between.slice(0,8).join(", ")}${between.length>8 ? ", …" : ""})` : "";
    status("auditResult", `Senza sostegno ai tick: ${unsupported.length}/${frames.length}. Minimo: ${area} blocchi² al tick ${weakestTick}. Perdite tra tick: ${between.length}${gaps}.`, unsupported.length>0);
    $("auditSeek").hidden = false;
    render();
}

function beginCandidate(actions) {
    stop(true);
    watchingCandidate = true;
    candidateQueue = null;
    loadActions(actions, true, false);
    cursor = Math.max(0, frames.length - 120);
    mode = "play";
    lastFrame = performance.now();
    render();
}

function watchProbe() {
    if (watchingCandidate) {
        stop();
        render();
        return;
    }
    stop();
    watchingCandidate = true;
    if (latestProbe) beginCandidate(latestProbe);
    else {
        loadActions([], true, false);
        render();
    }
}

function watchBest() {
    if (watching) {
        stop();
        render();
        return;
    }
    stop();
    if (!best) {
        status("job", "Attendo il primo giro completo…");
        watching = true;
        render();
        return;
    }
    beginWatch(best.actions);
}

function beginWatch(actions) {
    watching = true;
    queuedReplay = null;
    loadActions(actions, true);
    mode = "play";
    lastFrame = performance.now();
    render();
}

function animate(now) {
    if (mode === "manual" && now - tickTime > 1000) {
        stop();
        render();
    }
    if (mode === "manual" && now - tickTime >= TICK) {
        while (mode === "manual" && now - tickTime >= TICK) {
            tickTime += TICK;
            while (changes.length && changes[0].time <= tickTime) {
                const {key, active} = changes.shift();
                if (active) sampled.add(key);
                else sampled.delete(key);
            }
            const action = actionId(sampled);
            const state = step(map, course, frames[cursor], action);
            inputs.push(action);
            frames.push(state);
            cursor++;
            if (state.finished || state.fallen || cursor >= 20000) {
                updateBest(frames, inputs);
                stop();
            }
        }
        render(mode === "idle");
    } else if (mode === "play") {
        pending += Math.min(now - lastFrame, 250) * Number($("speed").value);
        lastFrame = now;
        if (pending >= TICK) {
            const ticks = Math.floor(pending / TICK);
            pending -= ticks * TICK;
            cursor = Math.min(cursor + ticks, frames.length - 1);
            if (cursor === frames.length - 1) {
                if (watchingCandidate && jobActive) {
                    if (candidateQueue) beginCandidate(candidateQueue);
                    else stop(true);
                } else if (watching && (queuedReplay || jobActive)) beginWatch(queuedReplay || best.actions);
                else stop();
            }
            render(mode === "idle");
        }
    }
    if (mode !== "idle" && cursor > 0) {
        const current = frames[cursor], previous = frames[cursor - 1];
        const fraction = Math.min(1, Math.max(0, (mode === "manual" ? now - tickTime : pending) / TICK));
        const yawDelta = ((current.yaw - previous.yaw + 180) % 360 + 360) % 360 - 180;
        paint({...current, x: previous.x + fraction * (current.x - previous.x),
            z: previous.z + fraction * (current.z - previous.z),
            yaw: previous.yaw + fraction * yawDelta}, fraction);
    }
    requestAnimationFrame(animate);
}

function download(name, content, mime = "text/plain") {
    const url = URL.createObjectURL(new Blob([content], {type: mime}));
    const link = document.createElement("a");
    link.href = url; link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function exportCsv() {
    const columns = ["tick", "input", "x", "z", "vx", "vz", "yaw", "omega",
        "start", "winding", "checkpoint", "collisions", "finished", "fallen", "startPhase", "finishPhase"];
    const rows = frames.map((s, i) => columns.map(key =>
        key === "input" ? (i ? ACTIONS[inputs[i - 1]] : "")
        : typeof s[key] === "boolean" ? Number(s[key]) : s[key]).join(","));
    download("raceline.csv", [columns.join(","), ...rows, ""].join("\n"), "text/csv");
}

async function post(path, data) {
    const res = await fetch(path, {method: "POST", headers: {"Content-Type": "application/json",
        "X-Raceline-Token": token}, body: JSON.stringify(data)});
    if (res.status === 403) throw new Error("Sessione scaduta. Ricarica la pagina.");
    const response = await res.json();
    if (!res.ok) throw new Error(response.error || "Richiesta non riuscita.");
    return response;
}

function setBusy(active) {
    jobActive = active;
    $("minutes").disabled = active;
    $("run").disabled = active;
    $("cancel").hidden = !active;
    $("import").disabled = active;
    $("builtin").disabled = active;
    $("watch").hidden = !active || orphanJob;
    $("candidate").hidden = !active || orphanJob;
}

async function poll() {
    try {
        const response = await fetch("/api/job");
        if (!response.ok) throw new Error("Il motore locale non risponde.");
        const job = await response.json();
        if (job.status === "running") {
            if (watchingCandidate && !orphanJob && job.probe_revision && job.probe_revision !== probeRevision) {
                const probe = await fetch("/api/probe").then(response => response.json());
                if (probe.tas) {
                    latestProbe = probe.tas;
                    if (watchingCandidate && mode === "play") candidateQueue = latestProbe;
                    else if (watchingCandidate) beginCandidate(latestProbe);
                    probeRevision = job.probe_revision;
                }
            }
            if (!orphanJob && job.revision && job.revision !== revision) {
                const preview = await fetch("/api/preview").then(response => response.json());
                if (preview.tas) {
                    const states = replay(map, course, preview.tas);
                    const last = states.at(-1);
                    if (last.finished && (!best || duration(last) < duration(best.frames.at(-1)))) {
                        updateBest(states, preview.tas);
                        if (watching && mode !== "play") beginWatch(best.actions);
                        else if (watching) queuedReplay = best.actions;
                        render();
                    }
                    revision = job.revision;
                }
            }
            if (job.budget && !orphanJob) {
                const format = sec => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
                $("jobProgress").hidden = false;
                $("jobProgress").max = job.budget;
                $("jobProgress").value = Math.min(job.elapsed, job.budget);
                status("job", `${format(job.elapsed)} / ${format(job.budget)} · ${job.phase || "Avvio"}`);
            } else status("job", job.log.at(-1) || "Ricerca in corso…");
            setTimeout(poll, 500);
            return;
        }
        if (orphanJob) {
            orphanJob = false;
            status("job", "Ricerca precedente terminata.");
        } else if (job.status === "complete" || job.status === "partial") {
            result = job.tas;
            const candidate = replay(map, course, result);
            const last = candidate.at(-1);
            if (job.status === "complete" && !last.finished)
                throw new Error("Il risultato del motore non coincide con il replay nel browser.");
            const improved = last.finished && (!best || duration(last) < duration(best.frames.at(-1)));
            updateBest(candidate, result);
            if (watching && improved) {
                if (mode === "play") queuedReplay = best.actions;
                else beginWatch(best.actions);
            }
            const ending = job.reason === "budget" ? "Tempo esaurito · " :
                job.reason === "user" ? "Fermata · " : "";
            status("job", ending + (last.finished ? `Giro valido · ${seconds(duration(last))} s`
                : `Parziale al tick ${last.tick}`));
            $("loadResult").hidden = false;
            render();
        } else if (job.status === "cancelled") status("job", job.reason === "budget"
            ? "Tempo esaurito. Nessun giro completo trovato." : "Ricerca fermata.");
        else status("job", job.log?.at(-1) || "Ricerca interrotta.", true);
    } catch (error) {
        status("job", error.message, true);
    }
    if (watchingCandidate && mode === "idle") { stop(); render(); }
    $("jobProgress").hidden = true;
    setBusy(false);
}

async function startSearch() {
    if (jobActive) return;
    const minutes = $("minutes");
    if (!minutes.reportValidity()) return;
    const budget_seconds = minutes.valueAsNumber * 60;
    setBusy(true);
    result = null;
    revision = probeRevision = latestProbe = null;
    $("loadResult").hidden = true;
    status("job", "Ricerca in corso…");
    try {
        await post("/api/start", {map: mapText, course: courseText, automatic: true,
            budget_seconds, incumbent: best?.actions});
        poll();
    } catch (error) {
        status("job", error.message, true);
        setBusy(false);
    }
}

async function applyTrack() {
    $("apply").disabled = true;
    try {
        const file = $("mapFile").files[0];
        let nextMap = mapText, nextScene = decoration;
        if (file?.name.toLowerCase().endsWith(".litematic")) {
            if (file.size > 2_000_000) throw new Error("File Litematic troppo grande.");
            const bytes = new Uint8Array(await file.arrayBuffer());
            let binary = "";
            for (const byte of bytes) binary += String.fromCharCode(byte);
            const imported = await post("/api/import", {file: btoa(binary)});
            nextMap = imported.map;
            nextScene = imported.scene;
        } else if (file) {
            nextMap = await file.text();
            nextScene = null;
        }
        const name = file?.name.replace(/\.[^.]+$/, "") || $("track").textContent;
        if (trackKey && best) records.set(trackKey, best.actions);
        setTrack(name, nextMap, $("courseText").value, [], nextScene);
        trackKey = null;
        $("builtin").value = "custom";
        $("trackDialog").close();
    } catch (error) {
        status("importStatus", error.message, true);
    }
    $("apply").disabled = false;
}

async function openBuiltin(key, fromSpawn = false) {
    const selector = $("builtin");
    if (trackKey && best) records.set(trackKey, best.actions);
    const previous = trackKey || (frames.length ? "custom" : "corkscrew");
    selector.disabled = true;
    try {
        if (!builtins.has(key)) {
            const salmon = key === "salmon";
            if (!salmon) corkScene ||= loadCorkScene();
            const [grid, rules, actions, scene] = await Promise.all([
                getText(salmon ? "/salmon.map" : "/corkscrew.map"),
                getText(salmon ? "/salmon.course" : "/corkscrew.course"),
                getText(salmon ? "/record.tas" : "/corkscrew.tas"),
                salmon ? {published:true} : corkScene.then(cork => ({cork})),
            ]);
            builtins.set(key, [grid, rules, parseTas(actions), scene]);
        }
        stock = builtins.get(key);
        const title = key === "salmon" ? "SalmonCircuit" : "Corkscrew Tunnel";
        const [grid, rules, actions, scene] = stock;
        setTrack(title, grid, rules, fromSpawn ? [] : actions, scene);
        trackKey = key;
        selector.value = key;
        const saved = records.get(key);
        if (saved && !fromSpawn) {
            const savedFrames = replay(map, course, saved);
            updateBest(savedFrames, saved);
            render();
        }
    } catch (error) {
        selector.value = previous;
        status("state", error.message, true);
    } finally {
        selector.disabled = jobActive;
    }
}

async function main() {
    const [session, assets, launchJob] = await Promise.all([
        fetch("/api/session").then(response => response.json()),
        loadAssets().catch(error => { console.warn("Asset IBR:", error); return null; }),
        fetch("/api/job").then(response => response.json()),
    ]);
    token = session.token;
    ibrAssets = assets;
    await openBuiltin("corkscrew", launchJob.launch_raw);
    if (!frames.length) return;
    $("builtin").onchange = () => openBuiltin($("builtin").value);
    switchView("chase");

    document.querySelectorAll("[data-view]").forEach(button =>
        button.onclick = () => switchView(button.dataset.view));
    $("cameraReset").onclick = () => { spectator.reset(); render(); };
    const viewport = $("scene");
    viewport.addEventListener("webglcontextlost", event => {
        event.preventDefault();
        switchView("map");
    });
    viewport.onpointerdown = event => {
        if (view !== "chase") return;
        dragPoint = [event.clientX, event.clientY];
        viewport.setPointerCapture(event.pointerId);
    };
    viewport.onpointermove = event => {
        if (!dragPoint || view !== "chase") return;
        spectator.orbit(event.clientX - dragPoint[0], event.clientY - dragPoint[1]);
        dragPoint = [event.clientX, event.clientY];
        render();
    };
    viewport.onlostpointercapture = () => dragPoint = null;
    viewport.addEventListener("wheel", event => {
        if (view !== "chase") return;
        event.preventDefault();
        spectator.zoom(event.deltaY);
        render();
    }, {passive: false});

    $("drive").onclick = startManual;
    $("play").onclick = play;
    $("showInputs").onchange = () => {
        inputOverlay.hidden = !$("showInputs").checked;
        render(false);
    };
    $("reset").onclick = () => { stop(); cursor = 0; render(); };
    $("timeline").oninput = () => { stop(); cursor = Number($("timeline").value); render(); };
    $("follow").onchange = render;
    $("tas").onchange = async () => {
        try {
            const file = $("tas").files[0];
            if (file) loadActions(parseTas(await file.text()));
        } catch (error) { status("state", error.message, true); }
        $("tas").value = "";
    };
    $("saveTas").onclick = () => download("raceline.tas", inputs.join("\n") + "\n");
    $("saveCsv").onclick = exportCsv;
    $("run").onclick = startSearch;
    $("cancel").onclick = async () => {
        try {
            await post("/api/cancel", {});
            if (orphanJob) poll();
        } catch (error) {
            status("job", error.message, true);
        }
    };
    $("watch").onclick = watchBest;
    $("candidate").onclick = watchProbe;
    $("audit").onclick = audit;
    $("auditSeek").onclick = () => { if (inspected) { stop(); cursor = inspected.weakestTick; render(); } };
    $("hitbox").onchange = () => {
        if (spectator) spectator.hitbox($("hitbox").checked);
        render();
    };
    $("coverage").closest("details").ontoggle = () => render();
    $("loadResult").onclick = () => { loadActions(result); play(); };
    $("reference").onclick = () => { loadActions(stock[2]); play(); };
    $("import").onclick = () => {
        stop();
        render();
        $("mapFile").value = ""; $("courseFile").value = "";
        $("courseText").value = courseText;
        status("importStatus", "");
        $("trackDialog").showModal();
    };
    $("courseFile").onchange = async () => {
        const file = $("courseFile").files[0];
        if (file) $("courseText").value = await file.text();
    };
    $("apply").onclick = applyTrack;
    $("stock").onclick = () => { $("trackDialog").close(); openBuiltin("corkscrew"); };

    function handleKey(event, down) {
        const key = controls[event.code];
        if (!key || mode !== "manual" || event.ctrlKey || event.metaKey || event.altKey) return;
        if (down && (event.target.matches?.("input,textarea,select") || event.target.isContentEditable)) return;
        event.preventDefault();
        if (down === pressed.has(event.code)) return;
        const wasActive = [...pressed.values()].includes(key);
        if (down) pressed.set(event.code, key);
        else pressed.delete(event.code);
        const active = [...pressed.values()].includes(key);
        if (wasActive !== active) changes.push({key, active, time: performance.now()});
    }
    const lookKeys = {KeyQ: "lookLeft", KeyE: "lookRight", KeyC: "lookBehind"};
    const changeLook = (event, active) => {
        const key = lookKeys[event.code];
        if (!key || !spectator || (active && (event.repeat || view === "map" ||
            event.ctrlKey || event.metaKey || event.altKey ||
            event.target.matches?.("input,textarea,select") || event.target.isContentEditable))) return;
        event.preventDefault();
        spectator.look(key, active);
        render();
    };
    window.addEventListener("keydown", event => changeLook(event, true));
    window.addEventListener("keyup", event => changeLook(event, false));
    window.addEventListener("keydown", event => handleKey(event, true));
    window.addEventListener("keyup", event => handleKey(event, false));
    const pause = () => {
        if (spectator) for (const key of Object.values(lookKeys)) spectator.look(key, false);
        if (mode !== "idle") stop();
        render();
    };
    window.addEventListener("blur", pause);
    document.addEventListener("visibilitychange", () => { if (document.hidden) pause(); });
    new ResizeObserver(render).observe($("scene").parentElement);
    requestAnimationFrame(animate);
    const currentJob = await fetch("/api/job").then(response => response.json());
    if (currentJob.launch_raw) {
        $("minutes").value = currentJob.budget / 60;
        setBusy(currentJob.status === "running");
        poll();
    } else if (currentJob.status === "running") {
        // A reloaded tab may not have the map used by the active job.
        status("job", "Una ricerca è già in corso. Annullala per ripartire da questa pagina.");
        orphanJob = true;
        setBusy(true);
    }
}

main().catch(error => status("state", error.message, true));
