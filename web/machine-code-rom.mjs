// SPDX-License-Identifier: MIT
import {JR800_LOGICAL_ROM_BYTES} from "./wasm-machine.mjs";

// Original HD6301 bootstrap for self-contained RAM programs. The only
// firmware calls supported are the exit sequence in sdk/lib/lcd/basic.s.
// No BASIC, interrupt handlers, character generator or manufacturer data.
const base = 0x8000;
const exit = 0x805e;

export function machineCodeRom() {
    // Unused entry points fetch an unsupported opcode, not a string of NOPs.
    const rom = new Uint8Array(JR800_LOGICAL_ROM_BYTES);
    rom.set([0x20, 0xfe], 0);                    // Reset: BRA * until RAM load
    rom[0xfeec - base] = 0x39;                   // RTS (no BASIC display)
    rom[0xf127 - base] = 0x39;                   // RTS (no BASIC workspace)
    rom.set([0x0f, 0x1a, 0x20, 0xfd], exit - base); // SEI / SLP / BRA back to SLP
    rom.set([base >> 8, base & 0xff], 0xfffe - base);
    return rom;
}

export function machineCodeProgramEnded(state) {
    return state?.executionState === "sleeping" && state.pc === exit + 2;
}
