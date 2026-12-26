// SPDX-License-Identifier: MIT
// Run the actual catalog binaries without user firmware. A read watchpoint
// covers every ROM data address, including all three character ranges.
import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {pathToFileURL} from "node:url";

const [directory, mode] = process.argv.slice(2);
const asset = name => pathToFileURL(resolve(directory, name));
const {WasmMachine} = await import(asset("wasm-machine.mjs"));
const {machineCodeRom, machineCodeProgramEnded} = await import(asset("machine-code-rom.mjs"));
const {jr800BasicBootExperimentConfiguration} = await import(asset("basic-boot-profile.mjs"));
const {programs} = JSON.parse(await readFile(asset("program-catalog.json"), "utf8"));
const selected = mode === "smoke"
    ? programs.filter(p => ["box-shift", "relic-dive-gfx", "poly-defender"].includes(p.id))
    : programs;
assert.ok(selected.length > 0);
const machine = await WasmMachine.createJr800(asset("jr800_wasm.mjs").href, {
    ...jr800BasicBootExperimentConfiguration(),
    ignoreUnsupportedIo: false,
});

try {
    machine.loadLogicalRom(machineCodeRom());
    assert.equal(machine.state().pc, 0x8000);
    assert.equal(machine.run(8).reason, "instruction-limit");
    assert.equal(machine.state().pc, 0x8000);
    assert.equal(machineCodeProgramEnded(machine.state()), false);
    for (const {id, file} of selected) {
        const run = (count, expected = "instruction-limit") => {
            const stop = machine.run(count);
            assert.equal(stop.reason, expected, `${id}: ${JSON.stringify(stop)}`);
        };
        machine.loadLogicalRom(machineCodeRom());
        const app = await readFile(asset(file));
        machine.loadProgram(app);
        for (let address = 0x8000; address <= 0xffff; ++address) {
            machine.setMemoryWatchpoint(address, "read", true);
        }
        run(220_000);
        const title = machine.lcdPanel().dots;
        assert.ok(title.includes(2) && title.includes(1), id);
        for (const key of ["space", "space", "keypad-6"]) {
            machine.setKeyboardKeyState(key, true);
            run(40_000);
            machine.setKeyboardKeyState(key, false);
            run(120_000);
        }
        assert.notDeepEqual(machine.lcdPanel().dots, title, id);
        machine.setKeyboardKeyState("break", true);
        run(250_000, "sleeping");
        assert.ok(machineCodeProgramEnded(machine.state()), id);
        assert.equal(machine.state().ignoredIoAccessCount, null, id);
        machine.setKeyboardKeyState("break", false);
        machine.loadProgram(app);
        assert.equal(machineCodeProgramEnded(machine.state()), false, id);
        run(220_000);
        assert.deepEqual(machine.lcdPanel().dots, title, id);
    }
    console.log(`Machine-code ROM: ${selected.length} programs, no ROM data reads, BREAK and reload passed`);
} finally {
    machine.destroy();
}
