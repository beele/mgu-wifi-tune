#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Build a deterministic, zero-libc, static Linux x86_64 ELF64 binary for mgu-wifi-ioctl."""
import os
import struct
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
C_PATH = os.path.join(ROOT, "src", "mgu_wifi_ioctl.c")
BUILD_DIR = os.path.join(ROOT, "build", "target")
OBJ_PATH = os.path.join(BUILD_DIR, "mgu_wifi_ioctl.o")
BIN_PATH = os.path.join(BUILD_DIR, "mgu-wifi-ioctl")


def main():
    os.makedirs(BUILD_DIR, exist_ok=True)
    cc = os.environ.get("CC", "clang")
    subprocess.check_call([
        cc, "-target", "x86_64-unknown-linux-gnu",
        "-Os", "-fno-pic", "-fno-pie", "-nostdlib",
        "-fno-stack-protector", "-fno-asynchronous-unwind-tables",
        "-fno-builtin", "-ffreestanding", "-fno-jump-tables",
        "-Wall", "-Wextra", "-Werror",
        "-c", C_PATH, "-o", OBJ_PATH,
    ])

    with open(OBJ_PATH, "rb") as f:
        obj = f.read()

    e_shoff = struct.unpack_from("<Q", obj, 40)[0]
    e_shentsize, e_shnum, e_shstrndx = struct.unpack_from("<HHH", obj, 58)

    def shdr(i):
        off = e_shoff + i * e_shentsize
        return struct.unpack_from("<IIQQQQIIQQ", obj, off)

    shstr = shdr(e_shstrndx)
    shstr_data = obj[shstr[4]:shstr[4] + shstr[5]]

    def sname(idx):
        end = shstr_data.index(b"\x00", idx)
        return shstr_data[idx:end].decode()

    sections = {}
    relas = []
    symtab = None
    strtab = None
    for i in range(e_shnum):
        s = shdr(i)
        nm = sname(s[0])
        sections[i] = (nm, s)
        if s[1] == 2:  # SHT_SYMTAB
            symtab = (s, obj[s[4]:s[4] + s[5]])
        elif nm == ".strtab":
            strtab = obj[s[4]:s[4] + s[5]]
        elif s[1] == 4:  # SHT_RELA
            relas.append((nm, s))

    order = []
    for wanted in (".text.start", ".text"):
        for i, (nm, s) in sections.items():
            if nm == wanted and s[5] > 0:
                order.append(i)
    for i, (nm, s) in sorted(sections.items(), key=lambda kv: kv[1][0]):
        if nm.startswith(".rodata") and s[5] > 0:
            order.append(i)

    BASE = 0x400000
    HDR_SIZE = 64 + 56
    code = bytearray()
    sec_vaddr = {}
    for i in order:
        nm, s = sections[i]
        align = max(1, s[8])
        while (HDR_SIZE + len(code)) % align != 0:
            code.append(0x90 if ".text" in nm else 0x00)
        sec_vaddr[i] = BASE + HDR_SIZE + len(code)
        code.extend(obj[s[4]:s[4] + s[5]])

    _, sym_bytes = symtab
    syms = []
    for off in range(0, len(sym_bytes), 24):
        st_name, st_info, _, st_shndx, st_value, _ = struct.unpack_from("<IBBHQQ", sym_bytes, off)
        syms.append((st_name, st_info, st_shndx, st_value))

    def sym_addr(idx):
        st_name, _, st_shndx, st_value = syms[idx]
        if st_shndx not in sec_vaddr:
            nm_end = strtab.index(b"\x00", st_name)
            raise RuntimeError(f"Unresolved symbol {strtab[st_name:nm_end].decode()} in sec {st_shndx}")
        return sec_vaddr[st_shndx] + st_value

    for _, s in relas:
        target_sec = s[7]
        if target_sec not in sec_vaddr:
            continue
        rdata = obj[s[4]:s[4] + s[5]]
        for off in range(0, len(rdata), 24):
            r_offset, r_info, r_addend = struct.unpack_from("<QQq", rdata, off)
            r_sym = r_info >> 32
            r_type = r_info & 0xffffffff
            S = sym_addr(r_sym)
            P = sec_vaddr[target_sec] + r_offset
            buf_off = (P - BASE) - HDR_SIZE
            if r_type in (2, 4):  # R_X86_64_PC32 / R_X86_64_PLT32
                val = (S + r_addend - P) & 0xffffffff
                struct.pack_into("<I", code, buf_off, val)
            elif r_type == 10:  # R_X86_64_32
                val = (S + r_addend) & 0xffffffff
                struct.pack_into("<I", code, buf_off, val)
            elif r_type == 11:  # R_X86_64_32S
                val = S + r_addend
                struct.pack_into("<i", code, buf_off, val)
            elif r_type == 1:  # R_X86_64_64
                val = (S + r_addend) & 0xffffffffffffffff
                struct.pack_into("<Q", code, buf_off, val)
            else:
                raise RuntimeError(f"Unsupported reloc type {r_type}")

    entry = sec_vaddr[order[0]]
    total_size = HDR_SIZE + len(code)

    ehdr = struct.pack(
        "<16sHHIQQQIHHHHHH",
        b"\x7fELF\x02\x01\x01\x00" + b"\x00" * 8,
        2, 62, 1, entry, 64, 0, 0, 64, 56, 1, 0, 0, 0,
    )
    phdr = struct.pack(
        "<IIQQQQQQ",
        1, 5, 0, BASE, BASE, total_size, total_size, 0x1000,
    )

    with open(BIN_PATH, "wb") as f:
        f.write(ehdr + phdr + code)
    os.chmod(BIN_PATH, 0o755)
    os.remove(OBJ_PATH)
    print(f"Built {BIN_PATH} ({total_size} bytes, entry={hex(entry)})")


if __name__ == "__main__":
    main()
