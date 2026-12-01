import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {ACTIONS, elapsedTicks, inspectSupport, readCourse, readMap, replay} from "./physics.mjs";

const read = name => readFileSync(new URL(name, import.meta.url), "utf8").trim();

for (const test of [
    {map: "salmon", course: "salmon_skip", file: "con_skip", seconds: "28.844115", csv: true, contacts: 0},
    {map: "corkscrew", course: "corkscrew-short", file: "corkscrew-short", seconds: "71.272649", csv: true, contacts: 0},
    {
        map: "corkscrew", course: "corkscrew-short", file: "../replays/Corkscrew-From-Scratch-1m11.421499",
        seconds: "71.421499", contacts: 2,
    },
]) {
    const map = readMap(read(test.map + ".map"));
    const course = readCourse(read(test.course + ".course"));
    const inputs = read(test.file + ".tas").split(/\s+/).map(Number);
    assert.ok(inputs.every(input => Number.isInteger(input) && input >= 0 && input < ACTIONS.length));
    const states = replay(map, course, inputs);
    assert.equal(states.length, inputs.length + 1);
    if (test.csv) {
        const [header, ...rows] = read(test.file + ".csv").split(/\r?\n/);
        const columns = header.split(",");
        assert.equal(states.length, rows.length);
        for (const [i, row] of rows.entries()) {
            const values = row.split(",");
            if (i) assert.equal(values[1], ACTIONS[inputs[i-1]]);
            for (const [j, key] of columns.entries()) {
                if (key !== "input")
                    assert.ok(Math.abs(Number(states[i][key]) - Number(values[j])) <= 1e-7,
                        `${test.file}, tick ${i}, field ${key}`);
            }
        }
    }
    const last = states.at(-1);
    assert.ok(last.finished);
    assert.equal(last.collisions, test.contacts);
    assert.equal((elapsedTicks(last) / 20).toFixed(6), test.seconds);
    assert.deepEqual(inspectSupport(map, states).unsupported, []);
    console.log(`${test.file} · ${test.seconds} s · ${states.length} verified states`);
}
