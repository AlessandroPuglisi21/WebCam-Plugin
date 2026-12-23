#!/usr/bin/env node
/*
 * Riallinea a pagine da 16 KB una libreria ELF64 precompilata a 4 KB.
 *
 *   node tools/align-16kb.js <lib.so> [...]           modifica i file sul posto
 *   node tools/align-16kb.js --check <lib.so> [...]   verifica soltanto (exit 1 se non conforme)
 *
 * libcomPro.so è fornita dal vendor senza sorgenti, quindi non può essere rilinkata con
 * -Wl,-z,max-page-size=16384. Lo script non tocca né il codice né gli indirizzi virtuali:
 * cambia solo gli offset nel file e gli header ELF. Se il layout non è gestibile in
 * sicurezza termina con un errore senza scrivere nulla.
 */
'use strict';
const fs = require('fs');

const PAGE = 0x4000;
const PT_NULL = 0, PT_LOAD = 1, PT_GNU_RELRO = 0x6474e552;
const PF_X = 1, PF_W = 2;
const SHF_ALLOC = 2, SHF_EXECINSTR = 4;

const floor = (n) => n - (n % PAGE);
const ceil = (n) => floor(n + PAGE - 1);
const mod = (n) => ((n % PAGE) + PAGE) % PAGE;

function parse(buf) {
    if (buf.readUInt32BE(0) !== 0x7f454c46) throw new Error('non è un file ELF');
    if (buf[4] !== 2 || buf[5] !== 1) throw new Error('non è ELF64 little-endian (le ABI a 32 bit non richiedono i 16 KB)');
    const u64 = (o) => Number(buf.readBigUInt64LE(o));
    const elf = { phoff: u64(32), shoff: u64(40), ph: [], sh: [] };
    const phentsize = buf.readUInt16LE(54), phnum = buf.readUInt16LE(56);
    const shentsize = buf.readUInt16LE(58), shnum = buf.readUInt16LE(60);
    for (let i = 0; i < phnum; i++) {
        const at = elf.phoff + i * phentsize;
        elf.ph.push({
            at, type: buf.readUInt32LE(at), flags: buf.readUInt32LE(at + 4), off: u64(at + 8), va: u64(at + 16),
            pa: u64(at + 24), filesz: u64(at + 32), memsz: u64(at + 40), align: u64(at + 48)
        });
    }
    for (let i = 0; i < shnum; i++) {
        const at = elf.shoff + i * shentsize;
        elf.sh.push({ at, flags: u64(at + 8), va: u64(at + 16), off: u64(at + 24), size: u64(at + 32) });
    }
    return elf;
}

function problems(buf) {
    const { ph } = parse(buf);
    const load = ph.filter((p) => p.type === PT_LOAD);
    const out = [];
    load.forEach((p, i) => {
        if (p.align < PAGE || p.align % PAGE) out.push(`LOAD ${i}: p_align 0x${p.align.toString(16)}`);
        if (mod(p.va - p.off)) out.push(`LOAD ${i}: offset e indirizzo non congruenti a 16 KB`);
        if (i && ceil(load[i - 1].va + load[i - 1].memsz) > floor(p.va)) out.push(`LOAD ${i}: condivide una pagina con il segmento precedente`);
    });
    ph.filter((p) => p.type === PT_GNU_RELRO).forEach((p) => {
        // Il linker arrotonda la fine per eccesso: renderebbe read-only anche .data/.bss.
        if (mod(p.va + p.memsz)) out.push('RELRO: la fine non è allineata a 16 KB');
    });
    return out;
}

function align(buf) {
    const elf = parse(buf);
    const load = elf.ph.filter((p) => p.type === PT_LOAD);
    if (load.length !== 2 || !(load[0].flags & PF_X) || (load[0].flags & PF_W) || !(load[1].flags & PF_W) || (load[1].flags & PF_X)) {
        throw new Error('layout non gestito: attesi esattamente due segmenti LOAD (R-X, RW-)');
    }
    const [rx, rw] = load;
    const insertAt = rw.off;
    const pad = mod(rw.va - rw.off);
    if (rx.off + rx.filesz > insertAt || elf.phoff >= insertAt) throw new Error('layout non gestito: segmenti sovrapposti nel file');
    // I dati non mappati (sezioni di debug, tabella delle sezioni) devono restare allineati a 8 byte.
    if (pad % 8) throw new Error('layout non gestito: padding non multiplo di 8');

    // Sposta in avanti tutto ciò che sta dal segmento RW in poi.
    elf.ph.forEach((p) => { if (p.off >= insertAt) p.off += pad; });
    elf.sh.forEach((s) => { if (s.off >= insertAt) s.off += pad; });

    // Se la coda del segmento RX cade nella prima pagina da 16 KB del segmento RW, passa al
    // segmento RW. È ammesso solo se lì non c'è codice eseguibile.
    const boundary = floor(rw.va);
    if (rx.va + rx.memsz > boundary) {
        if (elf.sh.length === 0 || elf.sh.some((s) => (s.flags & SHF_ALLOC) && (s.flags & SHF_EXECINSTR) && s.va + s.size > boundary)) {
            throw new Error('layout non gestito: codice eseguibile nella pagina condivisa con i dati');
        }
        const grow = rw.va - boundary;
        if (rw.off - grow !== rx.off + (boundary - rx.va)) throw new Error('layout non gestito: segmenti non contigui');
        rx.filesz = rx.memsz = boundary - rx.va;
        rw.va -= grow; rw.pa -= grow; rw.off -= grow;
        rw.filesz += grow; rw.memsz += grow;
    }
    load.forEach((p) => { p.align = PAGE; });

    // Accorcia RELRO all'ultimo confine di 16 KB, o lo rimuove se non ne contiene nessuno.
    elf.ph.filter((p) => p.type === PT_GNU_RELRO).forEach((p) => {
        const end = floor(p.va + p.memsz);
        if (end > p.va) p.filesz = p.memsz = end - p.va;
        else p.type = PT_NULL;
    });

    const out = Buffer.concat([buf.subarray(0, insertAt), Buffer.alloc(pad), buf.subarray(insertAt)]);
    const w64 = (v, o) => out.writeBigUInt64LE(BigInt(v), o);
    const shShift = elf.shoff >= insertAt ? pad : 0;
    w64(elf.shoff + shShift, 40);
    elf.ph.forEach((p) => {
        out.writeUInt32LE(p.type, p.at);
        [p.off, p.va, p.pa, p.filesz, p.memsz, p.align].forEach((v, i) => w64(v, p.at + 8 + i * 8));
    });
    elf.sh.forEach((s) => w64(s.off, s.at + shShift + 24));
    return out;
}

const args = process.argv.slice(2);
const checkOnly = args[0] === '--check';
const files = checkOnly ? args.slice(1) : args;
if (!files.length) {
    console.error('Uso: node tools/align-16kb.js [--check] <lib.so> [...]');
    process.exit(2);
}
for (const file of files) {
    try {
        const buf = fs.readFileSync(file);
        let issues = problems(buf);
        if (issues.length && !checkOnly) {
            const out = align(buf);
            issues = problems(out);
            if (!issues.length) {
                fs.writeFileSync(file, out);
                console.log(`${file}: riallineata a 16 KB`);
                continue;
            }
        }
        if (issues.length) {
            process.exitCode = 1;
            console.error(`${file}: NON conforme\n  ${issues.join('\n  ')}`);
        } else {
            console.log(`${file}: OK 16 KB`);
        }
    } catch (e) {
        process.exitCode = 1;
        console.error(`${file}: ${e.message}`);
    }
}
