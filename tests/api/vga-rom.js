#!/usr/bin/env node

import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";

const release = +process.env.TEST_RELEASE_BUILD;
const { V86 } = await import(release ? "../../build/libv86.mjs" : "../../src/main.js");
const emulator = new V86({
    wasm_path: new URL(release ? "../../build/v86.wasm" : "../../build/v86-debug.wasm", import.meta.url).pathname,
    bios: { url: new URL("../../bios/seabios.bin", import.meta.url).pathname },
    vga_bios: { url: new URL("../../bios/vgabios.bin", import.meta.url).pathname },
    memory_size: 8 * 1024 * 1024,
    autostart: false,
    disable_speaker: true,
    log_level: 0,
});
await new Promise(resolve => emulator.add_listener("emulator-ready", resolve));
const cpu = emulator.v86.cpu;
const ROM_START = 0xC0000;
const ROM_END = ROM_START + 0x4000;
const set_first_pam = value => cpu.devices.pci.pci_write8(0x8000005A, value);

async function run(code, force_compile = false)
{
    if(code) cpu.write_blob(new Uint8Array(code), 0x1000);
    cpu.segment_offsets[1] = 0;
    cpu.sreg[1] = 0;
    cpu.instruction_pointer[0] = 0x1000;
    cpu.flags[0] = 2;
    cpu.in_hlt[0] = 0;
    cpu.reg32[1] = 20000;
    cpu.update_state_flags();
    if(force_compile && !release)
    {
        await new Promise(resolve => {
            cpu.test_hook_did_finalize_wasm = () => {
                cpu.test_hook_did_finalize_wasm = null;
                resolve();
            };
            cpu.jit_force_generate(0x1000);
        });
    }
    emulator.run();
    for(let i = 0; i < 500 && !cpu.in_hlt[0]; i++) await pause(10);
    await emulator.stop();
    assert.equal(cpu.in_hlt[0], 1, "guest must reach HLT");
}

try
{
    set_first_pam(0x31);
    cpu.mem8.fill(0xA5, ROM_START - 0x10, ROM_END + 0x10);
    cpu.write8(ROM_START, 0xFF);
    cpu.write8(ROM_END - 1, 0xFF);
    assert.equal(cpu.read8(ROM_START), 0xA5);
    assert.equal(cpu.read8(ROM_END - 1), 0xA5);
    cpu.write8(ROM_END, 0xFF);
    assert.equal(cpu.read8(ROM_END), 0xFF);
    cpu.write16(ROM_START, 0x1234);
    assert.equal(cpu.read16(ROM_START), 0xA5A5);
    cpu.write32(ROM_END - 2, 0x11223344);
    assert.equal(cpu.read32s(ROM_END - 2), 0xA5FFA5A5 | 0);
    set_first_pam(0x33);
    cpu.write8(ROM_START, 0x5A);
    assert.equal(cpu.read8(ROM_START), 0x5A);
    set_first_pam(0x31);
    cpu.mem8[ROM_START] = 0xA5;

    const loop = [0x67, 0x66, 0xC7, 0x07, 0x44, 0x33, 0x22, 0x11,
        0x67, 0x66, 0x83, 0x07, 1, 0x66, 0x49, 0x75, 0xEF, 0xF4];
    for(const interpreter of [true, false])
    {
        cpu.set_jit_config(0, +interpreter);
        cpu.reg32[7] = ROM_START + 0x100;
        await run(loop, !interpreter);
        assert.equal(cpu.read32s(ROM_START + 0x100), 0xA5A5A5A5 | 0);
        cpu.reg32[7] = ROM_END;
        await run();
        assert.equal(cpu.read32s(ROM_END), 0x11223345);

        cpu.cr[4] |= 0x200;
        cpu.reg_xmm32s.fill(0);
        cpu.reg32[0] = 0;
        for(const [store, bytes] of [
            [[0x67, 0x88, 0x07], 1], [[0x67, 0x89, 0x07], 2],
            [[0x67, 0x0F, 0x13, 0x07], 8], [[0x67, 0x0F, 0x11, 0x07], 16],
        ])
        {
            const code = [...store, 0x66, 0x49, 0x75, 256 - store.length - 4, 0xF4];
            for(const crossing of [false, true])
            {
                const addr = crossing ? ROM_END - Math.max(1, bytes / 2) : ROM_START + 0x100;
                cpu.reg32[7] = addr;
                cpu.mem8.fill(0xA5, addr, addr + bytes);
                await run(code, !interpreter);
                for(let i = 0; i < bytes; i++)
                {
                    assert.equal(cpu.mem8[addr + i], addr + i < ROM_END ? 0xA5 : 0);
                }
                cpu.reg32[7] = ROM_END;
                await run();
                assert.ok(cpu.mem8.slice(ROM_END, ROM_END + bytes).every(x => x === 0));
            }
        }

        for(const opcode of [0xAA, 0xA4])
        {
            cpu.reg32[7] = ROM_START;
            cpu.reg32[6] = 0x20000;
            cpu.reg32[0] = 0xFF;
            cpu.mem8.fill(0xFF, 0x20000, 0x28000);
            await run([0x67, 0xF3, opcode, 0xF4], !interpreter);
            assert.ok(cpu.mem8.slice(ROM_START, ROM_END).every(x => x === 0xA5));
        }
    }
    console.log("VGA ROM scalar, boundary, interpreter, JIT, SSE, MOVSB and STOSB writes passed");
}
finally
{
    await emulator.destroy();
}
