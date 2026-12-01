// IBRonline/play · b638105 · https://github.com/IBRonline/play
// Renderer extraction: draw3D, gl3dBuild, atlas, voxel meshing and BoatCam.
// The adapter supplies track data and deterministic replay frames.
import {ACTIONS, HULL as HALF} from "/physics.mjs";

const DT = .05, HINF = 65535;
const lerp = (a,b,t) => a+(b-a)*t;
const clamp = (v,a,b) => Math.min(b,Math.max(a,v));
const wrapDegrees = value => ((value+180)%360+360)%360-180;
const lerpAngle = (a,b,t) => a+wrapDegrees(b-a)*t;
const forward = yaw => ({x:Math.sin(yaw*Math.PI/180),z:-Math.cos(yaw*Math.PI/180)});

async function bytes(encoded, compressed) {
    const data = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    if (!compressed) return data;
    return new Uint8Array(await new Response(
        new Blob([data]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer());
}

export async function loadCorkScene() {
    const scene = await fetch("/corkscrew-scene.json").then(response => response.json());
    const [floor, rle] = await Promise.all([bytes(scene.floor, true), bytes(scene.vox, true)]);
    return {...scene, floor: new Uint16Array(floor.buffer), rle};
}

export async function loadAssets() {
    const [meta,image,stock] = await Promise.all([
        fetch("/ibr-atlas.json").then(response=>response.json()),
        fetch("/ibr-atlas.png").then(response=>response.blob()).then(createImageBitmap),
        fetch("/ibr-salmon.json").then(response=>response.json()),
    ]);
    const [bin,rle] = await Promise.all([bytes(stock.bin,stock.z),bytes(stock.vox.d,stock.z)]);
    return {meta,image,stock,bin,rle};
}

function setup(canvas, assets) {
    const cv3 = canvas;
    const gl = canvas.getContext("webgl", {antialias:false,alpha:false,depth:true,stencil:false});
    if (!gl) throw new Error("WebGL non disponibile.");
    const G = {chunks: []};
    const cam = {yaw:0,pyaw:0};
    const settings = {camera:"boatcam",pitch3:20,rd3:96,boatWood:"oak",tex:true};
    const bcCfg = {stationaryLookAround:true,smoothness:50,turnLimitDisabled:true,snapSidewaysView:false,
        fixedPitch:false,perspective:"THIRD_PERSON"};
    const bcHeld = {lookBehind:false,lookLeft:false,lookRight:false};
    const MCAM = {y:0,p:0,d:1};
    const placing = 0, ed3 = false;
    const specPos = () => null, menuPan = () => false;
    let map, st, prev;
    const baseTex = new Map();
    const baseIndex = new Map(assets.meta.names.map((name,i)=>[name,i]));
    function getBaseTexture(name) {
        if (baseTex.has(name)) return baseTex.get(name);
        const i = baseIndex.get(name);
        if (i === undefined) return null;
        const tile = document.createElement("canvas");
        tile.width = tile.height = 16;
        tile.getContext("2d").drawImage(assets.image,(i%assets.meta.cols)*16,
            Math.floor(i/assets.meta.cols)*16,16,16,0,0,16,16);
        baseTex.set(name,tile);
        return tile;
    }
    const DYE = { white: 0xe9ecec, orange: 0xf07613, magenta: 0xbd44b3, light_blue: 0x3aafd9, yellow: 0xf8c527, lime: 0x70b919, pink: 0xed8dac, gray: 0x3e4447, light_gray: 0x8e8e86, cyan: 0x158991, purple: 0x792aac, blue: 0x35399d, brown: 0x724728, green: 0x546d1b, red: 0xa12722, black: 0x141519 };
    function colorFor(n) {
      if (n === 'ice' || n === 'frosted_ice') return 0xa9c9f4;
      if (n === 'packed_ice') return 0x8db3ea;
      if (n === 'blue_ice') return 0x6f9ff0;
      for (const k of ['light_blue', 'light_gray', 'white', 'orange', 'magenta', 'yellow', 'lime', 'pink', 'gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'])
        if (n.startsWith(k + '_')) { const c = DYE[k]; return n.includes('terracotta') ? shade(c, 0.75) : c; }
      const R = [[/snow|powder_snow/, 0xf0f4f7], [/quartz|calcite|bone_block/, 0xe8e3da], [/grass_block|moss/, 0x6aa84f], [/dirt|mud|podzol|farmland|path/, 0x866043], [/sandstone|sand|birch/, 0xd9cc9a], [/oak|planks|log|wood|barrel|chest|fence/, 0xa2824e], [/spruce|dark_oak/, 0x6b4f2f], [/glass|barrier/, 0xc3dde6], [/deepslate|blackstone|basalt|obsidian/, 0x3d3d45], [/brick/, 0x96614f], [/stone|cobble|andesite|tuff|gravel/, 0x8a8a8a], [/diorite/, 0xbcbcbc], [/granite/, 0x9a6c5a], [/prismarine/, 0x5aa59a], [/water/, 0x3f76e4], [/lava|magma/, 0xd8551b], [/iron|anvil/, 0xc8c8c8], [/gold/, 0xf3d140], [/emerald/, 0x3cc66a], [/diamond/, 0x63dbd5], [/netherrack|nether/, 0x6e2f2f], [/end_stone|purpur/, 0xd9d59a], [/leaves/, 0x4a8c2a], [/slime/, 0x7cc85e], [/honey/, 0xf1a42b]];
      for (const [re, c] of R) if (re.test(n)) return c;
      let h = 0; for (let i = 0; i < n.length; i++) h = (h * 31 + n.charCodeAt(i)) | 0;
      const g = 110 + (Math.abs(h) % 60); return (g << 16) | (g << 8) | (g + 6);
    }
    function shade(c, k) { return (Math.min(255, ((c >> 16) & 255) * k) << 16) | (Math.min(255, ((c >> 8) & 255) * k) << 8) | Math.min(255, (c & 255) * k); }
    const WOODS = {
      oak: [0x8a5a2b, 0x5c3a1c, 0x9b6a35, 0x6b4423], spruce: [0x6b4f2f, 0x46321d, 0x7a5a36, 0x4f3a22],
      birch: [0xc8b77a, 0x8f8152, 0xd7c68a, 0x9c8c5c], jungle: [0xa0734d, 0x6b4b31, 0xb07f56, 0x7a5638],
      acacia: [0xa85a32, 0x713b20, 0xb8653a, 0x80452a], dark_oak: [0x4a3018, 0x2f1e0f, 0x573a1f, 0x3a2513],
      mangrove: [0x773634, 0x4e2322, 0x86403d, 0x5c2a28], cherry: [0xe2b4ae, 0xb08580, 0xecc3bd, 0xa87a75],
      bamboo: [0xc9b04f, 0x8f7c33, 0xd6bd5c, 0x9a8640], crimson: [0x7e3a56, 0x55263a, 0x8e4562, 0x5f2b41],
      warped: [0x398382, 0x255857, 0x43918f, 0x2b6362],
    };
    const hexStr = n => '#' + (n & 0xffffff).toString(16).padStart(6, '0');
    function shadeHex(c, k) { const f = v => Math.max(0, Math.min(255, Math.round(v * k))); return (f((c >> 16) & 255) << 16) | (f((c >> 8) & 255) << 8) | f(c & 255); }
    function boatPal() {
      if (settings.boatWood === 'custom') { const c = parseInt(String(settings.boatColor || '#8a5a2b').slice(1), 16) || 0x8a5a2b; return [c, shadeHex(c, 0.66), shadeHex(c, 1.12), shadeHex(c, 0.78)]; }
      return WOODS[settings.boatWood] || WOODS.oak;
    }
    const ATLAS_N = 16, TS = 16, AW = ATLAS_N * TS;
    const atlas = document.createElement('canvas'); atlas.width = atlas.height = AW;
    const atx = atlas.getContext('2d', { willReadFrequently: true });
    const tiles = [], tileIdx = new Map(), tileAvg = new Uint32Array(ATLAS_N * ATLAS_N);
    let atlasPix = null, atlasStale = true, atlasVer = 0;
    const TEX_ALIAS = { snow_block: 'snow', grass_block: 'grass_block_top', podzol: 'podzol_top', mycelium: 'mycelium_top', dirt_path: 'dirt_path_top', quartz_block: 'quartz_block_top', smooth_stone_slab: 'smooth_stone', bamboo_planks: 'bamboo_planks', magma_block: 'magma', sandstone: 'sandstone_top', red_sandstone: 'red_sandstone_top' };
    const TINT_RE = /^(grass_block_top|oak_leaves|jungle_leaves|acacia_leaves|dark_oak_leaves|mangrove_leaves|vine|fern|short_grass|grass|lily_pad)$/;
    function strHash(n) { let h = 2166136261; for (let i = 0; i < n.length; i++) { h ^= n.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
    function rng(seed) { let x = (seed >>> 0) || 1; return () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; }; }
    function packLookup(n) {
      const b = n.replace(/^(waxed_)/, '').replace(/_(slab|stairs|wall|fence_gate|fence|carpet|pressure_plate)$/, '');
      const cs = [TEX_ALIAS[n], n, n + '_top', b, b + 's', b + '_block', b + '_planks', n + '_side', TEX_ALIAS[b]];
      for (const c of cs) if (c) { const tile = getBaseTexture(c); if (tile) return tile; }
      return null;
    }
    function procTile(name, col) {
      const d = new Uint8ClampedArray(TS * TS * 4), R = rng(strHash(name) * 31 + 7);
      const put = (x, y, c, k) => { const o = ((y & 15) * TS + (x & 15)) * 4; d[o] = ((c >> 16) & 255) * k; d[o + 1] = ((c >> 8) & 255) * k; d[o + 2] = (c & 255) * k; d[o + 3] = 255; };
      const mul = (x, y, k) => { const o = ((y & 15) * TS + (x & 15)) * 4; d[o] *= k; d[o + 1] *= k; d[o + 2] *= k; };
      const fill = (c, amp, clump) => { for (let y = 0; y < TS; y += clump) for (let x = 0; x < TS; x += clump) { const k = 1 - amp / 2 + R() * amp; for (let j = 0; j < clump; j++) for (let i = 0; i < clump; i++) put(x + i, y + j, c, k * (1 - amp / 4 + R() * amp / 2)); } };
      const walk = (c, n, len) => { for (let i = 0; i < n; i++) { let x = R() * 16 | 0, y = R() * 16 | 0; for (let j = 0; j < len; j++) { put(x, y, c, 1); if (R() < 0.5) x++; else y++; } } };
      if (name === 'ice' || name === 'frosted_ice') { fill(0x91b8fd, 0.08, 1); for (let i = 0; i < 4; i++) { const x = R() * 16 | 0, y = R() * 16 | 0, L = 3 + (R() * 6 | 0); for (let j = 0; j < L; j++) put(x + j, y + j, 0xd6e6ff, 1); } }
      else if (name === 'packed_ice') { fill(0x8db4f0, 0.1, 2); for (let i = 0; i < 16; i++) put(R() * 16 | 0, R() * 16 | 0, 0xb8d2fb, 1); for (let i = 0; i < 12; i++) put(R() * 16 | 0, R() * 16 | 0, 0x7299dc, 1); }
      else if (name === 'blue_ice') { fill(0x74a6fb, 0.1, 2); walk(0x5784e0, 4, 7); for (let i = 0; i < 10; i++) put(R() * 16 | 0, R() * 16 | 0, 0xa9caff, 1); }
      else if (/^snow/.test(name) || name === 'powder_snow') { fill(0xf1f9fa, 0.04, 1); for (let i = 0; i < 14; i++) put(R() * 16 | 0, R() * 16 | 0, 0xdbe7ee, 1); }
      else if (/brick/.test(name)) {
        fill(name === 'stone_bricks' ? 0x7d7d7d : col, 0.12, 1);
        for (let y = 0; y < TS; y++) for (let x = 0; x < TS; x++) { const row = y >> 2, off = (row & 1) ? 4 : 0, bx = (x + off) & 7; if ((y & 3) === 3 || bx === 7) mul(x, y, 0.68); else if ((y & 3) === 0 || bx === 0) mul(x, y, 1.12); }
      }
      else if (/planks$/.test(name)) {
        for (let y = 0; y < TS; y++) { const row = y >> 2, seam = (row * 7 + 3) & 15, g = 0.94 + R() * 0.1; for (let x = 0; x < TS; x++) { let k = g * (0.93 + R() * 0.1); if ((y & 3) === 3) k *= 0.7; else if (x === seam) k *= 0.74; else if (R() < 0.12) k *= 0.88; put(x, y, col, k); } }
      }
      else if (/concrete$|terracotta$/.test(name)) fill(col, 0.04, 1);
      else if (/wool$/.test(name)) { fill(col, 0.12, 1); }
      else if (/^(stone|cobblestone|andesite|diorite|granite|deepslate|tuff|gravel)/.test(name)) { fill(col, 0.22, 2); walk(shadeHex(col, 0.75), 3, 4); }
      else fill(col, 0.16, 1);
      return d;
    }
    function drawPackTile(x0, y0, img, tint) {
      const w = img.width; atx.imageSmoothingEnabled = w > TS; atx.clearRect(x0, y0, TS, TS); atx.drawImage(img, 0, 0, w, w, x0, y0, TS, TS);
      const id = atx.getImageData(x0, y0, TS, TS), d = id.data; let r = 0, g = 0, b = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 8) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
      r = n ? r / n : 128; g = n ? g / n : 128; b = n ? b / n : 128;
      for (let i = 0; i < d.length; i += 4) {
        if (d[i + 3] <= 8) { d[i] = r; d[i + 1] = g; d[i + 2] = b; }
        if (tint) { d[i] *= 0.47; d[i + 1] *= 0.74; d[i + 2] *= 0.36; }
        d[i + 3] = 255;
      }
      atx.putImageData(id, x0, y0);
    }
    function setTile(id) {
      const t = tiles[id], x0 = (id % ATLAS_N) * TS, y0 = Math.floor(id / ATLAS_N) * TS;
      if (t.name === 'boat_planks') {
        let w = 'oak', c = 0x8a5a2b; try { w = settings.boatWood; c = boatPal()[0]; } catch (e) {}
        const img = w !== 'custom' && packLookup(w + '_planks');
        if (img) drawPackTile(x0, y0, img, false); else atx.putImageData(new ImageData(procTile('boat_planks', c), TS, TS), x0, y0);
      } else {
        const img = packLookup(t.name);
        if (img) drawPackTile(x0, y0, img, TINT_RE.test(TEX_ALIAS[t.name] || t.name));
        else atx.putImageData(new ImageData(procTile(t.name, t.col), TS, TS), x0, y0);
      }
      atlasStale = true;
    }
    function tId(name, col) {
      let v = tileIdx.get(name); if (v !== undefined) return v;
      if (tiles.length >= ATLAS_N * ATLAS_N) return 0;
      v = tiles.length; tiles.push({ name, col: col === undefined ? 0x808080 : col }); tileIdx.set(name, v); setTile(v); return v;
    }
    function ensureAtlas() {
      if (!atlasStale && atlasPix) return;
      atlasPix = atx.getImageData(0, 0, AW, AW).data;
      for (let t = 0; t < tiles.length; t++) {
        const x0 = (t % ATLAS_N) * TS, y0 = Math.floor(t / ATLAS_N) * TS; let r = 0, g = 0, b = 0;
        for (let y = 0; y < TS; y++) for (let x = 0; x < TS; x++) { const o = ((y0 + y) * AW + x0 + x) * 4; r += atlasPix[o]; g += atlasPix[o + 1]; b += atlasPix[o + 2]; }
        tileAvg[t] = (Math.round(r / 256) << 16) | (Math.round(g / 256) << 8) | Math.round(b / 256);
      }
      atlasStale = false; atlasVer++;
    }
    const T_MISSING = tId('missing', 0x8a8a8a), T_BOAT = tId('boat_planks', 0x8a5a2b);
    const f32 = Math.fround;
    function bcMod(a) { a = f32(a); return f32(a - f32(Math.floor(a / 360 + 0.5)) * 360); }       // -> [-180, 180)
    function bcLerp(t, a, b) { a = bcMod(a); b = bcMod(b); return f32(a + f32(t * bcMod(b - a))); } // shortest way
    const bc = { prevX: 0, prevZ: 0, previousYaw: 0, yaw: 0, override: false, wasBehind: false, wasSide: false };
    function bcEnable() { bc.prevX = st.x; bc.prevZ = st.z; bc.previousYaw = bc.yaw = f32(st.yaw); }
    function bcCalculateYaw(lookLeft, lookRight) {
      let yaw = f32(st.yaw);
      const dx = st.x - bc.prevX, dz = st.z - bc.prevZ;   // movement since last BoatCam tick (blocks)
      const sm = f32(bcCfg.smoothness / 100);
      const towardMotion = off => {
        if (dx !== 0 || dz !== 0) {
          const vel = f32(Math.hypot(dz, dx));
          const direction = f32(f32(Math.atan2(dx, -dz) * 180 / Math.PI) + off); // motion heading in game yaw
          yaw = bcLerp(Math.min(1, vel / 3), yaw, direction);                   // full weight at 3 blocks/tick
        }
      };
      if (bcCfg.snapSidewaysView) {
        if (lookLeft) yaw -= 90; else if (lookRight) yaw += 90;
        else { towardMotion(0); yaw = bcLerp(sm, bc.previousYaw, yaw); }
      } else {
        let off = 0;
        if (lookLeft) { yaw -= 90; off = -90; } else if (lookRight) { yaw += 90; off = 90; }
        towardMotion(off); yaw = bcLerp(sm, bc.previousYaw, yaw);
      }
      bc.previousYaw = f32(yaw); bc.prevX = st.x; bc.prevZ = st.z;
      return f32(yaw);
    }
    function bcTick() {
      const side = bcHeld.lookLeft || bcHeld.lookRight;
      // shouldOverrideCamera: !stationaryLookAround || look keys || deltaMovement.lengthSqr() >= 0.01^2 (per tick)
      bc.override = !bcCfg.stationaryLookAround || side || (st.vx * st.vx + st.vz * st.vz) * DT * DT >= 1e-4;
      if (bc.override) bc.yaw = bcCalculateYaw(bcHeld.lookLeft, bcHeld.lookRight);
      let y = bc.yaw;
      if (!bcCfg.turnLimitDisabled) y = st.yaw + clamp(wrapDegrees(y - st.yaw), -105, 105); // vanilla boat head clamp
      if (bcHeld.lookBehind) y += 180;                                                      // third-person front
      const jump = bcHeld.lookBehind !== bc.wasBehind || (bcCfg.snapSidewaysView && side !== bc.wasSide);
      bc.wasBehind = bcHeld.lookBehind; bc.wasSide = side;
      cam.yaw = y; if (jump) cam.pyaw = y;
    }
    const paddle = { ph: [0, 0], mv: [false, false] }; // 0 = left, 1 = right
    function paddleTick(inp) {
      // vanilla: left paddle = (right && !left) || forward, right paddle = (left && !right) || forward
      const mv = [(inp.D && !inp.A) || inp.W, (inp.A && !inp.D) || inp.W];
      for (let i = 0; i < 2; i++) { paddle.mv[i] = !!mv[i]; paddle.ph[i] = mv[i] ? paddle.ph[i] + Math.PI / 8 : 0; }
    }
    function paddleAngles(i, a, rest) {
      const f = !rest && paddle.mv[i] ? lerp(paddle.ph[i] - Math.PI / 8, paddle.ph[i], a) : 0;
      return { dip: -lerp(-Math.PI / 3, -Math.PI / 12, (Math.sin(-f) + 1) / 2), sweep: lerp(-Math.PI / 4, Math.PI / 4, (Math.sin(-f + 1) + 1) / 2) };
    }
    const SKY = [0.66, 0.80, 0.92];
    function glProg(vs, fs) {
      const mk = (t, s) => { const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh)); return sh; };
      const p = gl.createProgram(); gl.attachShader(p, mk(gl.VERTEX_SHADER, vs)); gl.attachShader(p, mk(gl.FRAGMENT_SHADER, fs));
      gl.bindAttribLocation(p, 0, 'aP'); gl.bindAttribLocation(p, 1, 'aC'); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
      const u = {}, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
      for (let i = 0; i < n; i++) { const a = gl.getActiveUniform(p, i); u[a.name] = gl.getUniformLocation(p, a.name); }
      return { p, u };
    }
    const FOG = 'uniform vec3 uFog; uniform vec2 uFogR; varying vec3 vR; vec3 fog(vec3 c){ return mix(c, uFog, clamp((length(vR) - uFogR.x) / (uFogR.y - uFogR.x), 0.0, 1.0)); }';
    function glBuf(arr) { const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.STATIC_DRAW); return { b, n: arr.length / 6 }; }
    function pushQuad(a, q, r, g, b) { for (const i of [0, 1, 2, 0, 2, 3]) a.push(q[i * 3], q[i * 3 + 1], q[i * 3 + 2], r, g, b); }
    function pushBox(a, x0, y0, z0, x1, y1, z1, hex) {
      const r = ((hex >> 16) & 255) / 255, g = ((hex >> 8) & 255) / 255, b = (hex & 255) / 255;
      const f = (q, k) => pushQuad(a, q, r * k, g * k, b * k);
      f([x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1], 1); f([x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1], 0.5);
      f([x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0], 0.72); f([x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1], 0.9);
      f([x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0], 0.62); f([x1, y0, z0, x1, y0, z1, x1, y1, z1, x1, y1, z0], 0.8);
    }
    function pushBoxT(a, x0, y0, z0, x1, y1, z1, t, k) {
      pushQuad(a, [x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1], t, k, 1); pushQuad(a, [x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1], t, k * 0.5, 1);
      pushQuad(a, [x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0], t, k * 0.72, 2); pushQuad(a, [x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1], t, k * 0.9, 2);
      pushQuad(a, [x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0], t, k * 0.62, 0); pushQuad(a, [x1, y0, z0, x1, y0, z1, x1, y1, z1, x1, y1, z0], t, k * 0.8, 0);
    }
    function glAtlas() {
      ensureAtlas(); if (G.atlasTex && G.atlasVer === atlasVer) return;
      const up = (tx, src) => { gl.bindTexture(gl.TEXTURE_2D, tx); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src); for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, p, v); };
      if (!G.atlasTex) { G.atlasTex = gl.createTexture(); G.avgTex = gl.createTexture(); }
      up(G.atlasTex, new ImageData(new Uint8ClampedArray(atlasPix), AW, AW));
      const av = new Uint8ClampedArray(ATLAS_N * ATLAS_N * 4);
      for (let i = 0; i < ATLAS_N * ATLAS_N; i++) { const c = tileAvg[i]; av[i * 4] = c >> 16 & 255; av[i * 4 + 1] = c >> 8 & 255; av[i * 4 + 2] = c & 255; av[i * 4 + 3] = 255; }
      up(G.avgTex, new ImageData(av, ATLAS_N, ATLAS_N));
      G.atlasVer = atlasVer;
    }
    function glInit() {
      G.col = glProg(
        'attribute vec3 aP; attribute vec3 aC; uniform mat4 uVP; uniform mat4 uM; uniform vec3 uEye; varying vec3 vC; varying vec3 vR; void main(){ vec4 w = uM * vec4(aP, 1.0); vC = aC; vR = w.xyz - uEye; gl_Position = uVP * w; }',
        'precision mediump float; varying vec3 vC; uniform vec4 uTint; ' + FOG + ' void main(){ gl_FragColor = vec4(fog(vC * uTint.rgb), uTint.a); }');
      G.flo = glProg(
        'attribute vec3 aP; uniform mat4 uVP; uniform vec3 uEye; uniform vec2 uSize; varying vec2 vT; varying vec3 vR; varying vec3 vW; void main(){ vT = aP.xz / uSize; vR = aP - uEye; vW = aP; gl_Position = uVP * vec4(aP, 1.0); }',
        '#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\nvarying vec2 vT; varying vec3 vW; uniform sampler2D uTex; uniform sampler2D uIdx; uniform sampler2D uAtlas; uniform vec2 uIdxSize; uniform vec2 uLod; uniform sampler2D uShd; uniform vec4 uBt[8]; ' + FOG + ' void main(){ vec3 far = texture2D(uTex, vT).rgb; float k = clamp((length(vR) - uLod.x) / (uLod.y - uLod.x), 0.0, 1.0); vec3 c = far; vec2 cell = floor(vW.xz); vec4 ixv = texture2D(uIdx, (cell + 0.5) / uIdxSize); if (uLod.x > -1.5 && ixv.g > 0.5) discard; if (k < 1.0) { float id = floor(ixv.r * 255.0 + 0.5); vec2 tl = vec2(mod(id, 16.0), floor(id / 16.0)); c = mix(texture2D(uAtlas, (tl + fract(vW.xz)) / 16.0).rgb, far, k); } float sh = texture2D(uShd, vW.xz / uIdxSize).r; for (int i = 0; i < 8; i++) { vec4 b = uBt[i]; if (b.w > 0.01) { vec2 o = vW.xz - b.xy; float cs = cos(b.z), sn = sin(b.z); vec2 l = vec2(cs * o.x - sn * o.y, sn * o.x + cs * o.y) / vec2(0.72, 1.08); sh *= 1.0 - 0.42 * b.w * (1.0 - smoothstep(0.55, 1.0, length(l))); } } gl_FragColor = vec4(fog(c * sh), 1.0); }');
      const HP = '#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n#else\nprecision mediump float;\n#endif\n';
      G.blk = glProg(
        'attribute vec3 aP; attribute vec3 aC; uniform mat4 uVP; uniform mat4 uM; uniform vec3 uEye; varying vec3 vL; varying vec3 vC; varying vec3 vR; void main(){ vec4 w = uM * vec4(aP, 1.0); vL = aP; vC = aC; vR = w.xyz - uEye; gl_Position = uVP * w; }',
        HP + 'varying vec3 vL; varying vec3 vC; uniform sampler2D uAtlas; uniform sampler2D uAvg; uniform vec4 uTint; uniform vec2 uLod; ' + FOG +
        ' void main(){ float id = floor(vC.x + 0.5); vec2 tl = vec2(mod(id, 16.0), floor(id / 16.0));' +
        ' float ax = mod(vC.z + 0.01, 4.0); float fy = clamp(1.0 - fract(vL.y), 0.002, 0.998); vec2 f = ax < 0.5 ? vec2(fract(vL.z), fy) : (ax < 1.5 ? fract(vL.xz) : vec2(fract(vL.x), fy));' +
        ' vec3 avg = texture2D(uAvg, (tl + 0.5) / 16.0).rgb; float k = clamp((length(vR) - uLod.x) / (uLod.y - uLod.x), 0.0, 1.0);' +
        ' vec4 tx = texture2D(uAtlas, (tl + f) / 16.0); float ac = floor(vC.z / 4.0 + 0.01); if (ac > 0.5 && ac < 1.5 && tx.a < 0.5) discard; vec3 c = mix(tx.rgb, avg, k) * vC.y; if (ac > 2.5) c *= vec3(0.55, 0.78, 1.2); gl_FragColor = vec4(fog(c * uTint.rgb), uTint.a * (ac > 2.5 ? 0.55 : ac > 1.5 ? clamp(tx.a, 0.45, 0.8) : 1.0)); }');
      buildBoatMeshes();
      const r = [];
      pushBox(r, -0.22, 0.14, -0.6, 0.22, 0.34, 0.12, 0x34469a);
      pushBox(r, -0.25, 0.3, 0.02, 0.25, 0.95, 0.3, 0x2f9fb3);
      pushBox(r, -0.36, 0.5, -0.4, -0.25, 0.9, 0.2, 0x2f9fb3); pushBox(r, 0.25, 0.5, -0.4, 0.36, 0.9, 0.2, 0x2f9fb3);
      pushBox(r, -0.22, 0.95, -0.06, 0.22, 1.39, 0.38, 0xc68e6b);
      pushBox(r, -0.23, 1.3, -0.07, 0.23, 1.42, 0.39, 0x3b2a1a);
      G.rider = glBuf(r);
      G.skin = glProg('attribute vec3 aP; attribute vec3 aC; uniform mat4 uVP; uniform mat4 uM; uniform vec3 uEye; varying vec3 vC; varying vec3 vR; void main(){ vec4 w = uM * vec4(aP, 1.0); vC = aC; vR = w.xyz - uEye; gl_Position = uVP * w; }',
        'precision mediump float; varying vec3 vC; uniform sampler2D uSkin; uniform vec4 uTint; ' + FOG + ' void main(){ vec4 t = texture2D(uSkin, vC.xy); if (t.a < 0.5) discard; gl_FragColor = vec4(fog(t.rgb * vC.z * uTint.rgb), uTint.a); }');
      G.skinTex = null; G.skinMesh = glBuf(skinMesh('body')); G.skinHead = glBuf(skinMesh('head')); G.skinKey = '';
      try { G.defSkin = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, G.defSkin); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, defSkinCanvas());
        for (const [q, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, q, v); } catch (e) { G.defSkin = null; }
    }
    // ---------- player skin model (the skin from the account is worn by the rider) ----------
    function defSkinCanvas() {
      const c = document.createElement('canvas'); c.width = c.height = 64; const x = c.getContext('2d');
      const f = (col, a, b, w, h) => { x.fillStyle = col; x.fillRect(a, b, w, h); };
      const SK = '#b98a6d', HR = '#3b2814', SH = '#00a3a3', PN = '#3b3a96', BT = '#555555';
      f(SK, 0, 0, 32, 16); f(HR, 8, 0, 8, 8); f(HR, 0, 8, 32, 2); f(HR, 24, 8, 8, 7); f(HR, 0, 10, 8, 2); f(HR, 16, 10, 8, 2);
      f('#ffffff', 9, 12, 2, 1); f('#4a3a8c', 10, 12, 1, 1); f('#ffffff', 13, 12, 2, 1); f('#4a3a8c', 13, 12, 1, 1);
      f('#9c6b52', 11, 13, 2, 1); f('#6b4030', 11, 14, 2, 1);
      f(SH, 16, 16, 24, 16);
      for (const [u, v] of [[40, 16], [32, 48]]) { f(SH, u, v, 16, 8); f(SK, u, v + 8, 16, 8); f(SK, u + 8, v, 4, 4); }
      for (const [u, v] of [[0, 16], [16, 48]]) { f(PN, u, v, 16, 16); f(BT, u, v + 13, 16, 3); f(BT, u + 8, v, 4, 4); }
      return c;
    }
    function skinMesh(part) {
      const A = [];
      const face = (c, rc, sh) => { const [u, v, w, h] = rc, uv = [[u, v], [u + w, v], [u + w, v + h], [u, v + h]]; for (const i of [0, 1, 2, 0, 2, 3]) A.push(c[i][0], c[i][1], c[i][2], uv[i][0] / 64, uv[i][1] / 64, sh); };
      const box = (x0, y0, z0, x1, y1, z1, u, v, w, h, d, xf, e) => {
        e = e || 0; x0 -= e; y0 -= e; z0 -= e; x1 += e; y1 += e; z1 += e; const P = (x, y, z) => xf ? xf(x, y, z) : [x, y, z];
        face([P(x1, y1, z0), P(x0, y1, z0), P(x0, y0, z0), P(x1, y0, z0)], [u + d, v + d, w, h], 0.95);
        face([P(x0, y1, z1), P(x1, y1, z1), P(x1, y0, z1), P(x0, y0, z1)], [u + 2 * d + w, v + d, w, h], 0.7);
        face([P(x1, y1, z1), P(x1, y1, z0), P(x1, y0, z0), P(x1, y0, z1)], [u, v + d, d, h], 0.8);
        face([P(x0, y1, z0), P(x0, y1, z1), P(x0, y0, z1), P(x0, y0, z0)], [u + d + w, v + d, d, h], 0.75);
        face([P(x1, y1, z1), P(x0, y1, z1), P(x0, y1, z0), P(x1, y1, z0)], [u + d, v, w, d], 1);
        face([P(x1, y0, z0), P(x0, y0, z0), P(x0, y0, z1), P(x1, y0, z1)], [u + d + w, v, w, d], 0.55);
      };
      const rot = (th, oy, oz) => (x, y, z) => [x, y * Math.cos(th) - z * Math.sin(th) + oy, y * Math.sin(th) + z * Math.cos(th) + oz];
      const S = 0.0586, Y = 0.31, Z = 0.14, L = 12 * S, T = 2 * S, E = 0.03; // vanilla 0.9375 player scale
      for (const e of [0, E]) {
        const o = e ? 1 : 0;
        if (part !== 'body') box(-4 * S, Y + L, Z - 4 * S, 4 * S, Y + L + 8 * S, Z + 4 * S, o ? 32 : 0, 0, 8, 8, 8, null, e * 1.6);   // head / hat
        if (part === 'head') continue;
        box(-4 * S, Y, Z - T, 4 * S, Y + L, Z + T, 16, o ? 32 : 16, 8, 12, 4, null, e);                        // body / jacket
        const arm = rot(0.75, Y + L - T, Z), leg = rot(Math.PI / 2, Y, Z);
        box(4 * S, -10 * S, -T, 8 * S, 2 * S, T, 40, o ? 32 : 16, 4, 12, 4, arm, e);                           // right arm
        box(-8 * S, -10 * S, -T, -4 * S, 2 * S, T, o ? 48 : 32, 48, 4, 12, 4, arm, e);                         // left arm
        box(0, -L, -T, 4 * S, 0, T, 0, o ? 32 : 16, 4, 12, 4, leg, e);                                         // right leg
        box(-4 * S, -L, -T, 0, 0, T, o ? 0 : 16, 48, 4, 12, 4, leg, e);                                        // left leg
      }
      return A;
    }
    function buildBoatMeshes() {
      for (const k of ['hull', 'oarL', 'oarR', 'hitbox']) if (G[k]) gl.deleteBuffer(G[k].b);
      const TB = T_BOAT, h = [];
      // Minecraft boat proportions (1px = 1/16 block): 28x16x3 floor, 6px-tall sides, 16px front, 18px back
      pushBoxT(h, -0.5, 0, -0.875, 0.5, 0.1875, 0.875, TB, 0.7);
      pushBoxT(h, -0.625, 0.0625, -0.875, -0.5, 0.5625, 0.875, TB, 1); pushBoxT(h, 0.5, 0.0625, -0.875, 0.625, 0.5625, 0.875, TB, 1);
      pushBoxT(h, -0.5, 0.0625, -1.0, 0.5, 0.5625, -0.875, TB, 0.92); pushBoxT(h, -0.5625, 0.0625, 0.875, 0.5625, 0.5625, 1.0, TB, 0.92);
      G.hull = glBuf(h);
      // paddles, modelled outward from their oarlock pivot
      const oR = [], oL = [];
      pushBoxT(oR, 0, -0.0625, -0.0625, 1.125, 0.0625, 0.0625, TB, 0.78); pushBoxT(oR, 0.6875, -0.1875, -0.03125, 1.125, 0.1875, 0.03125, TB, 0.86);
      pushBoxT(oL, -1.125, -0.0625, -0.0625, 0, 0.0625, 0.0625, TB, 0.78); pushBoxT(oL, -1.125, -0.1875, -0.03125, -0.6875, 0.1875, 0.03125, TB, 0.86);
      G.oarR = glBuf(oR); G.oarL = glBuf(oL);
      // axis-aligned 1.375 x 0.5625 hitbox wireframe
      const hb = [], c = [0xde / 255, 0x92 / 255, 0x55 / 255], Y = 0.5625, cs = [[-HALF, -HALF], [HALF, -HALF], [HALF, HALF], [-HALF, HALF]];
      for (let i = 0; i < 4; i++) { const [x0, z0] = cs[i], [x1, z1] = cs[(i + 1) % 4]; for (const y of [0, Y]) hb.push(x0, y, z0, ...c, x1, y, z1, ...c); hb.push(x0, 0, z0, ...c, x0, Y, z0, ...c); }
      G.hitbox = glBuf(hb);
    }
    const tmpM = new Float32Array(16), ryM = new Float32Array(16), rzM = new Float32Array(16), oarM = new Float32Array(16);
    function drawOars(P, a, rest) {
      for (let i = 0; i < 2; i++) {
        const g = paddleAngles(i, a, rest), sg = i ? 1 : -1;
        let c = Math.cos(sg * g.sweep), sn = Math.sin(sg * g.sweep);
        ryM.set([c, 0, -sn, 0, 0, 1, 0, 0, sn, 0, c, 0, 0, 0, 0, 1]);
        c = Math.cos(-sg * g.dip); sn = Math.sin(-sg * g.dip);
        rzM.set([c, sn, 0, 0, -sn, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
        mul4(tmpM, ryM, rzM); tmpM[12] = sg * 0.6; tmpM[13] = 0.5; tmpM[14] = 0;
        mul4(oarM, modM, tmpM); gl.uniformMatrix4fv(P.u.uM, false, oarM);
        const o = i ? G.oarR : G.oarL; drawMesh(o.b, o.n);
      }
    }
    const VX_SKIP = /^(air|cave_air|void_air|structure_void|barrier|light)$/;
    const VX_CROSS = /(sapling|flower|tulip|orchid|allium|bluet|daisy|poppy|dandelion|cornflower|lily_of_the_valley|^grass$|short_grass|tall_grass|fern$|dead_bush|_roots$|vines?$|sprouts|torch|^.*mushroom$|^wheat$|carrots|potatoes|beetroots|sugar_cane|kelp|seagrass|cobweb|sweet_berry_bush|lantern|^lever$|_button$|_sign$|banner$|^chain$|tripwire)/;
    const VX_TRANS = /(glass$|^water$|^bubble_column$|slime_block|honey_block|stained_glass$)/;
    const VX_PANE = /(glass_pane|iron_bars)/;
    const VX_CUT = /(leaves|_door$|trapdoor|scaffolding|fence|_wall$|ladder|spawner|azalea$|rail$|redstone_wire|repeater|comparator)/;
    function vxHeight(n) {
      if (/_slab$/.test(n)) return 0.5;
      if (/carpet$|rail$|redstone_wire|pressure_plate$|lily_pad|repeater|comparator/.test(n)) return 1 / 16;
      if (n === 'snow') return 0.125;
      if (n === 'mud' || /^(water|bubble_column)$/.test(n)) return 14 / 16;
      if (n === 'farmland' || n === 'dirt_path') return 15 / 16;
      if (/trapdoor$/.test(n)) return 3 / 16;
      if (/_bed$/.test(n)) return 9 / 16;
      return 1;
    }
    const WATER_TC = new Map();
    function isWaterTile(t) { let v = WATER_TC.get(t); if (v === undefined) { const n = tiles[t] ? String(tiles[t].name).replace(/^minecraft:/, '').replace(/\[.*$/, '') : ''; v = /^(water|bubble_column)$/.test(n); WATER_TC.set(t, v); } return v; }
    function voxInfo(V) {
      if (V.info) return V.info;
      V.info = V.pal.map((n0, i) => {
        const n = String(n0).replace(/^minecraft:/, '').replace(/\[.*$/, '');
        if (!i || VX_SKIP.test(n)) return { cls: 0, h: 0, occ: false, t: 0 };
        const cls = VX_CROSS.test(n) ? 4 : VX_TRANS.test(n) ? 3 : VX_PANE.test(n) ? 5 : VX_CUT.test(n) ? 2 : 1, h = cls === 4 ? 1 : vxHeight(n);
        return { cls, h, wat: /^(water|bubble_column)$/.test(n), occ: cls === 1 && h === 1, t: tId(n, colorFor(n)) };
      });
      return V.info;
    }
    function voxBox(A, x0, y0, z0, x1, y1, z1, t, ac) {
      pushQuad(A, [x0, y1, z0, x1, y1, z0, x1, y1, z1, x0, y1, z1], t, 1, 1 + ac);
      pushQuad(A, [x0, y0, z0, x1, y0, z0, x1, y1, z0, x0, y1, z0], t, 0.72, 2 + ac);
      pushQuad(A, [x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1], t, 0.9, 2 + ac);
      pushQuad(A, [x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0], t, 0.62, 0 + ac);
      pushQuad(A, [x1, y0, z0, x1, y0, z1, x1, y1, z1, x1, y1, z0], t, 0.8, 0 + ac);
    }
    // ---------- baked sun shadows + ambient occlusion ----------
    const SUN = (() => { const x = 0.5, y = 1, z = 0.38, l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; })(), SH_DARK = 0.6;
    function shSolid(m) {
      if (m.vox) {
        const V = m.vox, I = voxInfo(V), d = V.d, sx = V.sx, sy = V.sy, sz = V.sz;
        if (V.shTop === undefined) { let t = 0; for (let i = d.length - 1; i >= 0; i--) { const c = d[i] && I[d[i]]; if (c && (c.cls === 1 || c.cls === 2)) { t = Math.floor(i / (sx * sz)) + 1; break; } } V.shTop = t + V.y0; }
        return { top: V.shTop, f: (x, y, z) => { const fy = Math.floor(y), ly = fy - V.y0; if (x < 0 || z < 0 || ly < 0 || x >= sx || z >= sz || ly >= sy) return false; const n = d[(ly * sz + z) * sx + x]; if (!n) return false; const c = I[n]; return !!c && (c.cls === 1 || c.cls === 2) && y - fy < (c.h || 1); } };
      }
      const W = m.W, H = m.H, hh = k => (!m.hgt || m.hgt[k] === HINF) ? 1 : m.hgt[k] / 8; let top = 0;
      for (let k = 0; k < W * H; k++) if (m.wall[k]) top = Math.max(top, hh(k));
      return { top, f: (x, y, z) => { if (x < 0 || z < 0 || x >= W || z >= H || y < 0) return false; const k = z * W + x; return !!m.wall[k] && y < hh(k); } };
    }
    function shLit(S, x, y, z) {
      const st = 0.35, dx = SUN[0] * st, dy = SUN[1] * st, dz = SUN[2] * st;
      for (let i = 0; i < 600; i++) { if (y >= S.top) return true; x += dx; y += dy; z += dz; if (S.f(Math.floor(x), y, Math.floor(z))) return false; }
      return true;
    }
    function shadowTex(m) {
      const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      let R = m.W * m.H <= 262144 ? 2 : 1; if (Math.max(m.W, m.H) * R > max) R = 1;
      if (Math.max(m.W, m.H) > max) { G.shdTex = null; return; }
      const S = shSolid(m), w = m.W * R, h = m.H * R, px = new Uint8Array(w * h);
      const off = [[-0.5, 0], [0.5, 0], [0, -0.5], [0, 0.5], [-0.5, -0.5], [0.5, -0.5], [-0.5, 0.5], [0.5, 0.5]];
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
        const x = (i + 0.5) / R, z = (j + 0.5) / R; let v = 1;
        if (S.top > 0) { let n = 0; for (const o of off) if (S.f(Math.floor(x + o[0]), 0.5, Math.floor(z + o[1]))) n++; v = (1 - 0.06 * n) * (shLit(S, x, 0.02, z) ? 1 : SH_DARK); }
        px[j * w + i] = Math.round(v * 255);
      }
      if (!G.shdTex) G.shdTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, G.shdTex); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, w, h, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, px); gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      for (const [q, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, q, v);
    }
    function voxChunks(m, CH) {
      const V = m.vox, I = voxInfo(V), sx = V.sx, sy = V.sy, sz = V.sz, d = V.d, fl = -1 - V.y0, out = [];
      const at = (x, y, z) => (x < 0 || z < 0 || y < 0 || x >= sx || z >= sz || y >= sy) ? 0 : d[(y * sz + z) * sx + x];
      const SS = shSolid(m), shQ = (A, f) => { for (let i = A.length - 32; i < A.length; i += 6) A[i] *= f; };
      const shTop = (A, x, y1, z) => { const yy = y1 + 0.5, s = (dx, dz) => SS.f(x + dx, yy, z + dz) ? 1 : 0, cv = (dx, dz) => { const a1 = s(dx, 0), a2 = s(0, dz); return 1 - 0.15 * (a1 && a2 ? 3 : a1 + a2 + s(dx, dz)); }, v = [cv(-1, -1), cv(1, -1), cv(1, 1), cv(-1, 1)], o = A.length - 32; [0, 1, 2, 0, 2, 3].forEach((q, i) => { A[o + i * 6] *= v[q]; }); if (!shLit(SS, x + 0.5, y1 + 0.02, z + 0.5)) shQ(A, SH_DARK); };
      for (let cz = 0; cz < sz; cz += CH) for (let cx = 0; cx < sx; cx += CH) {
        const a = [], tr = [];
        for (let z = cz; z < Math.min(sz, cz + CH); z++) for (let x = cx; x < Math.min(sx, cx + CH); x++) {
          for (let ly = 0; ly < sy; ly++) {
            const id = d[(ly * sz + z) * sx + x]; if (!id) continue; const b = I[id]; if (!b || !b.cls) continue;
            const y0 = ly + V.y0, A = b.cls === 3 ? tr : a, ac = b.cls === 1 ? 0 : b.cls === 3 ? (b.wat ? 12 : 8) : 4, t = b.t;
            if (b.cls === 4) { const e0 = 0.15, e1 = 0.85, y1 = y0 + 1; pushQuad(A, [x + e0, y0, z + e0, x + e1, y0, z + e1, x + e1, y1, z + e1, x + e0, y1, z + e0], t, 0.9, ac); pushQuad(A, [x + e1, y0, z + e0, x + e0, y0, z + e1, x + e0, y1, z + e1, x + e1, y1, z + e0], t, 0.8, ac); continue; }
            if (b.cls === 5) { const ep0 = 0.4375, ep1 = 0.5625, y1 = y0 + b.h; pushQuad(A, [x + ep0, y0, z, x + ep1, y0, z, x + ep1, y1, z, x + ep0, y1, z], t, 0.72, ac); pushQuad(A, [x + ep0, y0, z + 1, x + ep1, y0, z + 1, x + ep1, y1, z + 1, x + ep0, y1, z + 1], t, 0.9, ac); pushQuad(A, [x, y0, z + ep0, x, y0, z + ep1, x, y1, z + ep1, x, y1, z + ep0], t, 0.62, ac); pushQuad(A, [x + 1, y0, z + ep0, x + 1, y0, z + ep1, x + 1, y1, z + ep1, x + 1, y1, z + ep0], t, 0.8, ac); pushQuad(A, [x + ep0, y1, z, x + ep1, y1, z, x + ep1, y1, z + 1, x + ep0, y1, z + 1], t, 1, 1 + ac); continue; }
            const h = b.h, y1 = y0 + h;
            const vis = (nx, ny, nz) => { const n = at(nx, ny, nz); if (!n) return true; const c = I[n]; if (!c || !c.cls) return true; if (c.occ) return false; if (n === id && b.cls >= 2) return false; if (b.wat && c.wat) return false; return true; };
            if ((ly !== fl || b.wat) && (h < 1 || vis(x, ly + 1, z))) { pushQuad(A, [x, y1, z, x + 1, y1, z, x + 1, y1, z + 1, x, y1, z + 1], t, 1, 1 + ac); shTop(A, x, y1, z); }
            if (vis(x, ly - 1, z)) pushQuad(A, [x, y0, z, x + 1, y0, z, x + 1, y0, z + 1, x, y0, z + 1], t, 0.5, 1 + ac);
            if (vis(x, ly, z - 1)) pushQuad(A, [x, y0, z, x + 1, y0, z, x + 1, y1, z, x, y1, z], t, 0.72, 2 + ac);
            if (vis(x, ly, z + 1)) { pushQuad(A, [x, y0, z + 1, x + 1, y0, z + 1, x + 1, y1, z + 1, x, y1, z + 1], t, 0.9, 2 + ac); if (!shLit(SS, x + 0.5, y0 + h / 2, z + 1.05)) shQ(A, SH_DARK); }
            if (vis(x - 1, ly, z)) pushQuad(A, [x, y0, z, x, y0, z + 1, x, y1, z + 1, x, y1, z], t, 0.62, ac);
            if (vis(x + 1, ly, z)) { pushQuad(A, [x + 1, y0, z, x + 1, y0, z + 1, x + 1, y1, z + 1, x + 1, y1, z], t, 0.8, ac); if (!shLit(SS, x + 1.05, y0 + h / 2, z + 0.5)) shQ(A, SH_DARK); }
          }
          const k = z * m.W + x;
          if (m.wall[k] && m.hgt && m.hgt[k] === HINF && !at(x, fl, z) && !at(x, fl + 1, z)) voxBox(a, x, 0, z, x + 1, 1, z + 1, m.wt[k], 0);
        }
        out.push({ a, tr, x: cx + CH / 2, z: cz + CH / 2 });
      }
      return out;
    }
    function gl3dBuild(m) {
      if (!gl) return;
      try {
        if (!G.col) glInit();
        for (const c of G.chunks) { if (c.b) gl.deleteBuffer(c.b); if (c.tb) gl.deleteBuffer(c.tb); } G.chunks = [];
        const CH = 32, W = m.W, H = m.H, wh = (x, z) => { if (x < 0 || z < 0 || x >= W || z >= H) return 1e9; const k = z * W + x; return !m.wall[k] ? 0 : (!m.hgt || m.hgt[k] === HINF) ? 1 : m.hgt[k] / 8; };
        if (m.vox) { for (const c of voxChunks(m, CH)) { const o = { x: c.x, z: c.z, b: null, n: 0, tb: null, tn: 0 }; if (c.a.length) { const bf = glBuf(c.a); o.b = bf.b; o.n = bf.n; } if (c.tr.length) { const bf = glBuf(c.tr); o.tb = bf.b; o.tn = bf.n; } if (o.b || o.tb) G.chunks.push(o); } } else
        for (let cz = 0; cz < H; cz += CH) for (let cx = 0; cx < W; cx += CH) {
          const a = [];
          for (let z = cz; z < Math.min(H, cz + CH); z++) for (let x = cx; x < Math.min(W, cx + CH); x++) {
            const k = z * W + x; if (!m.wall[k]) continue;
            const t = m.wt ? m.wt[k] : T_MISSING, h = wh(x, z); let b;
            pushQuad(a, [x, h, z, x + 1, h, z, x + 1, h, z + 1, x, h, z + 1], t, 1, 1);
            b = wh(x, z - 1); if (b < h) pushQuad(a, [x, b, z, x + 1, b, z, x + 1, h, z, x, h, z], t, 0.72, 2);
            b = wh(x, z + 1); if (b < h) pushQuad(a, [x, b, z + 1, x + 1, b, z + 1, x + 1, h, z + 1, x, h, z + 1], t, 0.9, 2);
            b = wh(x - 1, z); if (b < h) pushQuad(a, [x, b, z, x, b, z + 1, x, h, z + 1, x, h, z], t, 0.62, 0);
            b = wh(x + 1, z); if (b < h) pushQuad(a, [x + 1, b, z, x + 1, b, z + 1, x + 1, h, z + 1, x + 1, h, z], t, 0.8, 0);
          }
          if (a.length) { const bf = glBuf(a); G.chunks.push({ b: bf.b, n: bf.n, x: cx + CH / 2, z: cz + CH / 2 }); }
        }
        glAtlas();
        const useTex = settings.tex !== false && !!m.ft;
        const fc = document.createElement('canvas'); fc.width = W; fc.height = H;
        { const fx = fc.getContext('2d'), im = fx.createImageData(W, H), d = im.data;
          for (let k = 0; k < W * H; k++) { const c = useTex ? tileAvg[m.wall[k] ? m.wt[k] : m.ft[k]] : m.col[k]; d[k * 4] = c >> 16 & 255; d[k * 4 + 1] = c >> 8 & 255; d[k * 4 + 2] = c & 255; d[k * 4 + 3] = 255; }
          fx.putImageData(im, 0, 0); }
        const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        G.idxOk = useTex && W <= max && H <= max;
        if (G.idxOk) {
          const ix = new Uint8Array(W * H * 4); for (let k = 0; k < W * H; k++) { ix[k * 4] = m.wall[k] ? m.wt[k] : m.ft[k]; if (m.vox && !m.wall[k] && (m.ft[k] === m.tVoid || isWaterTile(m.ft[k]))) ix[k * 4 + 1] = 255; }
          if (!G.idxTex) G.idxTex = gl.createTexture();
          gl.bindTexture(gl.TEXTURE_2D, G.idxTex); gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, ix);
          for (const [p, v] of [[gl.TEXTURE_MIN_FILTER, gl.NEAREST], [gl.TEXTURE_MAG_FILTER, gl.NEAREST], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, p, v);
        }
        if (G.lineBuf) gl.deleteBuffer(G.lineBuf.b);
        { const la = [];
          for (const {left,right,z,y} of m.timingLines) for (let x=left,i=0;x<right;x+=.5,i++) {
            const end=Math.min(right,x+.5);
            for(let j=0;j<2;j++) {
              const z0=z+(j-1)*.25, c=(i+j)&1 ? .07 : .96;
              pushQuad(la,[x,y,z0,end,y,z0,end,y,z0+.25,x,y,z0+.25],c,c,c);
            }
          }
          G.lineBuf = la.length ? glBuf(la) : null;
        }
        let sc = 1, pw, ph, cw, chh;
        for (;;) { cw = Math.max(1, Math.ceil(fc.width * sc)); chh = Math.max(1, Math.ceil(fc.height * sc)); pw = 1 << Math.ceil(Math.log2(cw)); ph = 1 << Math.ceil(Math.log2(chh)); if ((pw <= max && ph <= max && pw * ph <= 4194304) || sc < 0.02) break; sc *= 0.5; }
        const pc = document.createElement('canvas'); pc.width = pw; pc.height = ph;
        const p2 = pc.getContext('2d'); p2.fillStyle = m.bg; p2.fillRect(0, 0, pw, ph); p2.imageSmoothingEnabled = sc < 1; p2.drawImage(fc, 0, 0, cw, chh);
        if (!G.floorTex) G.floorTex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, G.floorTex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, pc);
        gl.generateMipmap(gl.TEXTURE_2D);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        G.size = [W * pw / cw, H * ph / chh];
        if (G.floorBuf) gl.deleteBuffer(G.floorBuf.b);
        G.floorBuf = glBuf([0, 0, 0, 0, 0, 0, W, 0, 0, 0, 0, 0, W, 0, H, 0, 0, 0, 0, 0, 0, 0, 0, 0, W, 0, H, 0, 0, 0, 0, 0, H, 0, 0, 0]);
        if (G.groundBuf) gl.deleteBuffer(G.groundBuf.b);
        const bgc = parseInt(m.bg.slice(1), 16), E = 3000, ga = [], gy = m.vox ? m.vox.y0 - 0.25 : -0.25;
        pushQuad(ga, [-E, gy, -E, W + E, gy, -E, W + E, gy, H + E, -E, gy, H + E], ((bgc >> 16) & 255) / 255, ((bgc >> 8) & 255) / 255, (bgc & 255) / 255);
        G.groundBuf = glBuf(ga);
        try {
            if (m.largeScene) { if (G.shdTex) gl.deleteTexture(G.shdTex); G.shdTex = null; }
            else shadowTex(m);
        } catch (e) { console.warn('shadows off:', e); G.shdTex = null; }
        G.ok = true;
      } catch (e) { console.warn('3D disabled:', e); G.ok = false; }
    }
    const projM = new Float32Array(16), viewM = new Float32Array(16), vpM = new Float32Array(16), modM = new Float32Array(16), idM = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    function mul4(o, a, b) { for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3]; }
    let boatY = 0;
    function setModel(x, z, yaw, y = boatY) { const SL = setModel.l || (setModel.l = [0, 0, 0, 0]); SL[0] = x; SL[1] = z; SL[2] = yaw; SL[3] = y; const t = -yaw * Math.PI / 180, c = Math.cos(t), s = Math.sin(t); modM.fill(0); modM[0] = c; modM[2] = -s; modM[5] = 1; modM[8] = s; modM[10] = c; modM[12] = x; modM[13] = y; modM[14] = z; modM[15] = 1; }
    function drawMesh(m, n, mode) { gl.bindBuffer(gl.ARRAY_BUFFER, m); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12); gl.drawArrays(mode === undefined ? gl.TRIANGLES : mode, 0, n); }
    const view3D = { ex: 0, ey: 0, ez: 0, pitch: 0, fp: false, drawn: 0 };
    function headYaw(b, cy) {
      if (settings.camera !== 'boatcam' || cy == null || !isFinite(cy)) return b;
      const c = cy - (bcHeld.lookBehind ? 180 : 0);
      return b + clamp(wrapDegrees(c - b), -105, 105);
    }
    function headM(hy) {
      const L = setModel.l; if (!L) return; const x = L[0], z = L[1], yw = L[2], y = L[3]; if (hy == null || !isFinite(hy)) hy = yw;
      const Zp = 0.14, tb = -yw * Math.PI / 180, th = -hy * Math.PI / 180;
      setModel(x + (Math.sin(tb) - Math.sin(th)) * Zp, z + (Math.cos(tb) - Math.cos(th)) * Zp, hy, y);
    }
    function draw3D(a) {
      const W = cv3.width, H = cv3.height;
      let bx = lerp(prev.x, st.x, a), bz = lerp(prev.z, st.z, a), byaw = lerpAngle(prev.yaw, st.yaw, a), by = lerp(prev.y || 0, st.y || 0, a); const SPc = specPos(); if (SPc) { bx = SPc.x; bz = SPc.z; byaw = SPc.yaw; by = SPc.y; } boatY = by;
      const bcOn = settings.camera === 'boatcam', edM = placing === 3 && ed3;
      const cyaw = SPc ? SPc.yaw : lerpAngle(cam.pyaw, cam.yaw, a);
      // BoatCam: first person unless looking behind (the mod switches to third-person-front for look-behind)
      const fp = !SPc && !edM && bcOn && bcCfg.perspective === 'FIRST_PERSON' && !bcHeld.lookBehind;
      const pitchDeg = bcOn && bcCfg.fixedPitch ? bcCfg.pitch : +settings.pitch3;
      let pr = (edM ? ec.pitch : clamp(pitchDeg + MCAM.p, -30, 89)) * Math.PI / 180, yr = (edM ? ec.yaw : cyaw + MCAM.y) * Math.PI / 180, cp = Math.cos(pr);
      let dx = Math.sin(yr) * cp, dy = -Math.sin(pr), dz = -Math.cos(yr) * cp;
      let ex = bx, ey = 1.2 + by, ez = bz;
      if (fp) { const f = forward(byaw); ex -= f.x * 0.12; ez -= f.z * 0.12; }
      else { const dist = 4 * MCAM.d; ex -= dx * dist; ey -= dy * dist; ez -= dz * dist; if (ey < by + 0.3) ey = by + 0.3; }
      if (edM) { ex = ec.tx - dx * ec.dist; ey = ec.ty - dy * ec.dist; ez = ec.tz - dz * ec.dist; }
      if (!edM && typeof rpCam === 'function') { const RC = rpCam(); if (RC) { yr = RC.yaw * Math.PI / 180; pr = RC.pitch * Math.PI / 180; cp = Math.cos(pr); dx = Math.sin(yr) * cp; dy = -Math.sin(pr); dz = -Math.cos(yr) * cp; ex = RC.x; ey = RC.y; ez = RC.z; } }
      if (!edM && menuPan()) { const c0 = panCtr(); yr = performance.now() / 1000 * 0.12; pr = 0.36; cp = Math.cos(pr); dx = Math.sin(yr) * cp; dy = -Math.sin(pr); dz = -Math.cos(yr) * cp; ex = c0.x - dx * c0.r; ey = c0.y - dy * c0.r; ez = c0.z - dz * c0.r; }
      view3D.ex = ex; view3D.ey = ey; view3D.ez = ez; view3D.pitch = pitchDeg; view3D.fp = fp;
      const rd0 = settings.quality === 'low' ? Math.min(+settings.rd3, 48) : +settings.rd3, rd = edM ? Math.max(rd0, Math.min(320, ec.dist * 2 + 64)) : rd0;
      const fov = 70 * Math.PI / 180, f = 1 / Math.tan(fov / 2), near = fp ? 0.05 : 0.1, far = rd + 4;
      projM.fill(0); projM[0] = f / (W / H); projM[5] = f; projM[10] = (far + near) / (near - far); projM[11] = -1; projM[14] = 2 * far * near / (near - far);
      // lookAt(eye, eye + d, up): s = d x up = (-dz, 0, dx)
      let sx = -dz, sz = dx; const sl = Math.hypot(sx, sz) || 1; sx /= sl; sz /= sl; const sy = 0;
      const ux = sy * dz - sz * dy, uy = sz * dx - sx * dz, uz = sx * dy - sy * dx;
      viewM[0] = sx; viewM[4] = sy; viewM[8] = sz; viewM[12] = -(sx * ex + sy * ey + sz * ez);
      viewM[1] = ux; viewM[5] = uy; viewM[9] = uz; viewM[13] = -(ux * ex + uy * ey + uz * ez);
      viewM[2] = -dx; viewM[6] = -dy; viewM[10] = -dz; viewM[14] = dx * ex + dy * ey + dz * ez;
      viewM[3] = 0; viewM[7] = 0; viewM[11] = 0; viewM[15] = 1;
      view3D.cam = { ex, ey, ez, dx, dy, dz, sx, sz, ux, uy, uz, f, asp: W / H };
      mul4(vpM, projM, viewM);
      gl.viewport(0, 0, W, H);
      gl.clearColor(SKY[0], SKY[1], SKY[2], 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LEQUAL); gl.disable(gl.CULL_FACE); gl.disable(gl.BLEND); gl.depthMask(true);
      gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(1);
      const fogA = rd * 0.55, fogB = rd;
      let P = G.flo; gl.useProgram(P.p);
      gl.uniformMatrix4fv(P.u.uVP, false, vpM); gl.uniform3f(P.u.uEye, ex, ey, ez); gl.uniform2f(P.u.uSize, G.size[0], G.size[1]);
      gl.uniform3f(P.u.uFog, SKY[0], SKY[1], SKY[2]); gl.uniform2f(P.u.uFogR, fogA, fogB);
      glAtlas();
      const lod = settings.tex !== false ? [Math.min(18, rd * 0.35), Math.min(34, rd * 0.65)] : [-2, -1];
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, G.floorTex); gl.uniform1i(P.u.uTex, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, G.atlasTex); gl.uniform1i(P.u.uAtlas, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, G.avgTex);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, G.idxOk ? G.idxTex : G.avgTex); gl.uniform1i(P.u.uIdx, 3);
      gl.uniform2f(P.u.uIdxSize, map.W, map.H); if (G.idxOk) gl.uniform2f(P.u.uLod, lod[0], lod[1]); else gl.uniform2f(P.u.uLod, -2, -1);
      if (!G.whiteTex) { G.whiteTex = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, G.whiteTex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.LUMINANCE, 1, 1, 0, gl.LUMINANCE, gl.UNSIGNED_BYTE, new Uint8Array([255])); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST); }
      gl.activeTexture(gl.TEXTURE4); gl.bindTexture(gl.TEXTURE_2D, G.shdTex || G.whiteTex); gl.uniform1i(P.u.uShd, 4);
      const MPP = typeof MP !== 'undefined' && MP.ws ? MP.draw() : [];
      { const bt = new Float32Array(32); let bn = 0; const addB = (x, z, yw, y) => { y = y || 0; const w = Math.max(0, 1 - Math.abs(y) / 3); if (bn < 8 && w > 0) { bt.set([x - SUN[0] / SUN[1] * y, z - SUN[2] / SUN[1] * y, -yw * Math.PI / 180, w], bn * 4); bn++; } };
        addB(bx, bz, byaw, by); for (const q of MPP) addB(q.sx, q.sz, q.syaw, q.sy);
        const ul = P.u['uBt[0]'] || P.u.uBt; if (ul) gl.uniform4fv(ul, bt); }
      drawMesh(G.floorBuf.b, G.floorBuf.n);
      P = G.col; gl.useProgram(P.p);
      gl.uniformMatrix4fv(P.u.uVP, false, vpM); gl.uniform3f(P.u.uEye, ex, ey, ez);
      gl.uniform3f(P.u.uFog, SKY[0], SKY[1], SKY[2]); gl.uniform2f(P.u.uFogR, fogA, fogB);
      gl.uniformMatrix4fv(P.u.uM, false, idM); gl.uniform4f(P.u.uTint, 1, 1, 1, 1);
      drawMesh(G.groundBuf.b, G.groundBuf.n);
      if (G.lineBuf && !(map.starts && map.starts.length)) drawMesh(G.lineBuf.b, G.lineBuf.n);
      const hx = Math.sin(yr), hz = -Math.cos(yr), R = 23; let drawn = 0;
      const B = G.blk; gl.useProgram(B.p);
      gl.uniformMatrix4fv(B.u.uVP, false, vpM); gl.uniform3f(B.u.uEye, ex, ey, ez);
      gl.uniform3f(B.u.uFog, SKY[0], SKY[1], SKY[2]); gl.uniform2f(B.u.uFogR, fogA, fogB); gl.uniform2f(B.u.uLod, lod[0], lod[1]);
      gl.uniform1i(B.u.uAtlas, 1); gl.uniform1i(B.u.uAvg, 2);
      gl.uniformMatrix4fv(B.u.uM, false, idM); gl.uniform4f(B.u.uTint, 1, 1, 1, 1);
      for (const c of G.chunks) {
        const vx = c.x - ex, vz = c.z - ez;
        if (Math.hypot(vx, vz) - R > rd) continue; // beyond fog
        if (!edM && vx * hx + vz * hz < -R) continue; // behind the camera
        if (c.b) drawMesh(c.b, c.n); drawn++;
      }
      view3D.drawn = drawn;
      setModel(bx, bz, byaw); gl.uniformMatrix4fv(B.u.uM, false, modM);
      drawMesh(G.hull.b, G.hull.n); drawOars(B, a, false); if (typeof trDraw === 'function') trDraw(B, bx, bz, typeof by === 'number' ? by : boatY, MPP);
      let gp = null;
      if (settings.ghost && best && race.racing) {
        const tau = (prev.tick + a) - race.lapStartT - best.off0, n = best.d.length / 3;
        if (tau >= 0 && tau < n - 1) { const i = Math.floor(tau), fr = tau - i, d = best.d; gp = [lerp(d[i * 3], d[i * 3 + 3], fr), lerp(d[i * 3 + 1], d[i * 3 + 4], fr), lerpAngle(d[i * 3 + 2], d[i * 3 + 5], fr)]; }
      }
      const ghostOn = (U) => { gl.uniform4f(U.u.uTint, 1.7, 1.7, 1.9, 0.38); gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false); };
      const ghostOff = (U) => { gl.depthMask(true); gl.disable(gl.BLEND); gl.uniform4f(U.u.uTint, 1, 1, 1, 1); };
      if (gp) { setModel(gp[0], gp[1], gp[2]); gl.uniformMatrix4fv(B.u.uM, false, modM); ghostOn(B); drawMesh(G.hull.b, G.hull.n); drawOars(B, a, true); ghostOff(B); }
      const mpPeers = MPP;
      for (const q of mpPeers) { if (SPc && q.sx === SPc.x && q.sz === SPc.z) continue; setModel(q.sx, q.sz, q.syaw, q.sy); gl.uniformMatrix4fv(B.u.uM, false, modM); drawMesh(G.hull.b, G.hull.n); }
      if (G.skin && G.defSkin && G.skinMesh) {
        const S = G.skin; gl.useProgram(S.p); gl.uniformMatrix4fv(S.u.uVP, false, vpM); gl.uniform3f(S.u.uEye, ex, ey, ez); gl.uniform3f(S.u.uFog, SKY[0], SKY[1], SKY[2]); gl.uniform2f(S.u.uFogR, fogA, fogB);
        gl.uniform4f(S.u.uTint, 1, 1, 1, 1); gl.activeTexture(gl.TEXTURE0); gl.uniform1i(S.u.uSkin, 0);
        const one = (tex, hy) => { gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniformMatrix4fv(S.u.uM, false, modM); drawMesh(G.skinMesh.b, G.skinMesh.n); if (G.skinHead) { headM(hy); gl.uniformMatrix4fv(S.u.uM, false, modM); drawMesh(G.skinHead.b, G.skinHead.n); } };
        if (!fp) { setModel(bx, bz, byaw); one(!SPc && G.skinOn && G.skinTex ? G.skinTex : G.defSkin, SPc ? SPc.yaw + (+SPc.q.hr || 0) : headYaw(byaw, cyaw)); }
        for (const q of mpPeers) { if (SPc && q.sx === SPc.x && q.sz === SPc.z) continue; setModel(q.sx, q.sz, q.syaw, q.sy); one(G.defSkin, q.syaw + (+q.hr || 0)); }
        if (gp) { setModel(gp[0], gp[1], gp[2]); ghostOn(S); one(G.defSkin); ghostOff(S); }
        gl.useProgram(P.p);
      } else {
      gl.useProgram(P.p);
      if (!fp) { setModel(bx, bz, byaw);
        if (G.skinOn && G.skin && G.skinTex && G.skinMesh) {
          const S = G.skin; gl.useProgram(S.p); gl.uniformMatrix4fv(S.u.uVP, false, vpM); gl.uniform3f(S.u.uEye, ex, ey, ez); gl.uniform3f(S.u.uFog, SKY[0], SKY[1], SKY[2]); gl.uniform2f(S.u.uFogR, fogA, fogB);
          gl.uniform4f(S.u.uTint, 1, 1, 1, 1); gl.uniformMatrix4fv(S.u.uM, false, modM); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, G.skinTex); gl.uniform1i(S.u.uSkin, 0);
          drawMesh(G.skinMesh.b, G.skinMesh.n); if (G.skinHead) { headM(headYaw(byaw, cyaw)); gl.uniformMatrix4fv(S.u.uM, false, modM); drawMesh(G.skinHead.b, G.skinHead.n); } gl.useProgram(P.p);
        } else { gl.uniformMatrix4fv(P.u.uM, false, modM); drawMesh(G.rider.b, G.rider.n); } }
      if (gp) { setModel(gp[0], gp[1], gp[2]); gl.uniformMatrix4fv(P.u.uM, false, modM); ghostOn(P); drawMesh(G.rider.b, G.rider.n); ghostOff(P); }
      for (const q of mpPeers) { if (SPc && q.sx === SPc.x && q.sz === SPc.z) continue; setModel(q.sx, q.sz, q.syaw, q.sy); gl.uniformMatrix4fv(P.u.uM, false, modM); drawMesh(G.rider.b, G.rider.n); }
      }
      if (settings.hitbox) {
        modM.set(idM); modM[12] = bx; modM[13] = by; modM[14] = bz; gl.uniformMatrix4fv(P.u.uM, false, modM); gl.uniform4f(P.u.uTint, 1, 1, 1, 1);
        gl.disable(gl.DEPTH_TEST); drawMesh(G.hitbox.b, G.hitbox.n, gl.LINES); gl.enable(gl.DEPTH_TEST);
      }
      if (G.chunks.some(c => c.tb)) {
        gl.useProgram(B.p); gl.uniformMatrix4fv(B.u.uM, false, idM); gl.uniform4f(B.u.uTint, 1, 1, 1, 1);
        gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
        for (const c of G.chunks) { if (!c.tb) continue; const vx = c.x - ex, vz = c.z - ez; if (Math.hypot(vx, vz) - R > rd) continue; drawMesh(c.tb, c.tn); }
        gl.depthMask(true); gl.disable(gl.BLEND); gl.useProgram(P.p);
      }
      if (map.regions.length && !regHidden()) {
        if (G.regV !== map.regV || G.regMap !== map || G.regCp !== (race.racing ? race.cp : -1)) gl3dRegions();
        if (G.regBuf) {
          gl.uniformMatrix4fv(P.u.uM, false, idM); gl.uniform4f(P.u.uTint, 1, 1, 1, 0.33);
          gl.enable(gl.BLEND); gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA); gl.depthMask(false);
          drawMesh(G.regBuf.b, G.regBuf.n);
          gl.depthMask(true); gl.disable(gl.BLEND); gl.uniform4f(P.u.uTint, 1, 1, 1, 1);
        }
      }
      if (placing === 3 && ed3) edOverlay();
    }

    function decodeVoxels(rle, size) {
        const data = new Uint16Array(size);
        let pos = 0, index = 0;
        const vint = () => {
            let value = 0, shift = 0, digit;
            do { digit = rle[pos++]; value |= (digit & 127) << shift; shift += 7; } while (digit & 128);
            return value;
        };
        while (pos < rle.length && index < size) {
            const id = vint(), count = vint();
            data.fill(id, index, index + count);
            index += count;
        }
        if (index !== size) throw Error("Dati voxel incompleti.");
        return data;
    }

    function fromCork(scene) {
        const {W,H,pal,floor,rle,height,y0} = scene, N = W*H;
        const ids = pal.map(name => {
            const key = name.replace(/^minecraft:/, "");
            return key === "air" ? T_MISSING : tId(key, colorFor(key));
        });
        const vox = {sx:W,sy:height,sz:H,y0,pal,d:decodeVoxels(rle,N*height)};
        return {W,H,ft:Uint16Array.from(floor,id=>ids[id]),wt:new Uint16Array(N),
            wall:new Uint8Array(N),col:new Uint32Array(N),vox,bg:"#17191d",regions:[],
            tVoid:T_MISSING,largeScene:true};
    }

    function fromPublished() {
        const {stock:d,bin,rle} = assets, N=d.W*d.H;
        let offset=0;
        const take = n => { const part=bin.slice(offset,offset+n); offset+=n; return part; };
        const mat=take(N), wall=take(N), col=new Uint32Array(take(N*4).buffer);
        const floor=new Uint16Array(take(N*2).buffer), upper=new Uint16Array(take(N*2).buffer);
        const hgt=new Uint16Array(take(N*2).buffer);
        const ids=d.pal.map(p=>p ? tId(p[0],p[1]) : T_MISSING);
        const X = d.vox, data = decodeVoxels(rle, X.sx*X.sy*X.sz);
        return {W:d.W,H:d.H,mat,wall,col,hgt,bg:d.bg,
            ft:Uint16Array.from(floor,i=>ids[i]),wt:Uint16Array.from(upper,i=>ids[i]),
            vox:{sx:X.sx,sy:X.sy,sz:X.sz,y0:X.y0,pal:X.pal,d:data},regions:[]};
    }

    function fromGrid(grid, decoration) {
        const W=grid.width,H=grid.depth,N=W*H;
        const col=new Uint32Array(N),wall=new Uint8Array(N);
        const ft=new Uint16Array(N),wt=new Uint16Array(N),voxels=new Uint16Array(2*N);
        const names=["minecraft:air"], palette=new Map([[names[0],0]]);
        function material(hex,name) {
            const rgb=hex ? parseInt(hex,16) : colorFor(name);
            return [tId(name,rgb),rgb];
        }
        function voxel(name) {
            const full="minecraft:"+name;
            if (!palette.has(full)) { palette.set(full,names.length); names.push(full); }
            return palette.get(full);
        }
        for(let z=0;z<H;z++) for(let x=0;x<W;x++) {
            const i=z*W+x, floor=grid.floor[z][x], isWall=grid.walls[z][x]==="#";
            const hex=decoration?.floor?.[i], upper=decoration?.upper?.[i];
            const lowerName=decoration?.materials?.[hex] ||
                (floor==="B" ? "blue_ice" : floor==="I" ? "packed_ice" : "water");
            const upperName=decoration?.materials?.[upper] || "packed_mud";
            [ft[i],col[i]]=material(hex,lowerName);
            wall[i]=isWall;
            if (isWall) [wt[i]]=material(upper,upperName);
            voxels[i]=voxel(lowerName);
            if (isWall) voxels[N+i]=voxel(upperName);
        }
        return {W,H,col,wall,ft,wt,bg:"#15171b",
            vox:{sx:W,sy:2,sz:H,y0:-1,pal:names,d:voxels},regions:[]};
    }

    let stockMap, corkMap, origin, inputFrames, lastTick = -1;
    const reset = () => { MCAM.y=0; MCAM.p=0; MCAM.d=1; };
    function setTrack(grid, course, decoration) {
        inputFrames=null;
        reset();
        if (decoration?.published) {
            stockMap ||= fromPublished();
            map=stockMap;
            // Origins align the upstream spawn with the modeled spawn. Physics keeps its own grid.
            // The upstream ice is one block above its render origin along the replay.
            origin={x:-53095,z:85295,y:1};
        } else if (decoration?.cork) {
            corkMap ||= fromCork(decoration.cork);
            map=corkMap;
            origin={x:grid.x,z:grid.z,y:0};
        } else {
            map=fromGrid(grid,decoration);
            origin={x:grid.x,z:grid.z,y:0};
        }
        const lines=course.start.z===course.finish.z && course.start.left===course.finish.left &&
            course.start.right===course.finish.right ? [course.start] : [course.start,course.finish];
        map.timingLines=lines.map(line=>({left:line.left-origin.x,right:line.right-origin.x,z:line.z-origin.z,y:origin.y+.012}));
        gl3dBuild(map);
        if (!G.ok) throw new Error("Renderer IBR non disponibile.");
    }

    function local(s) {
        return {...s,x:s.x-origin.x,z:s.z-origin.z,y:origin.y-(s.fallen ? .25 : 0)};
    }

    function follow(frames, inputs, cursor) {
        if (frames!==inputFrames || cursor<lastTick) {
            inputFrames=frames;
            st=prev=local(frames[0]);
            bcEnable();
            bc.wasBehind=bc.wasSide=false;
            cam.yaw=cam.pyaw=st.yaw;
            paddle.ph.fill(0);
            paddle.mv.fill(false);
            lastTick=0;
        }
        while(lastTick<cursor) {
            const keys=ACTIONS[inputs[lastTick]] || "";
            prev=st;
            st=local(frames[++lastTick]);
            cam.pyaw=cam.yaw;
            bcTick();
            paddleTick(Object.fromEntries([..."WASD"].map(key=>[key,keys.includes(key)])));
        }
    }

    function draw(_state, mode, frames, inputs, cursor, alpha=1) {
        const ratio=Math.min(devicePixelRatio || 1,1.5);
        const width=Math.round(canvas.clientWidth*ratio),height=Math.round(canvas.clientHeight*ratio);
        if (!width || !height || !G.ok) return;
        if (canvas.width!==width) canvas.width=width;
        if (canvas.height!==height) canvas.height=height;
        follow(frames,inputs,cursor);
        bcCfg.perspective=mode==="aboard" ? "FIRST_PERSON" : "THIRD_PERSON";
        draw3D(alpha);
    }

    function look(key,active) {
        if (!Object.hasOwn(bcHeld,key)) return;
        bcHeld[key]=active;
        if (st) {
            cam.pyaw=cam.yaw;
            bcTick();
        }
    }

    return {draw,setTrack,reset,look,
        hitbox(visible) { settings.hitbox = visible; },
        orbit(dx,dy) {
            MCAM.y=(MCAM.y-.38*dx)%360;
            MCAM.p=clamp(MCAM.p+.35*dy,-15,55);
        },
        zoom(amount) { MCAM.d=clamp(MCAM.d*Math.exp(amount*.001),.7,5); }
    };
}

export class Spectator {
    constructor(canvas, assets) { Object.assign(this,setup(canvas,assets)); }
}
