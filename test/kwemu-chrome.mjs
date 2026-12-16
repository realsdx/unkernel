// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 unkernel contributors
// zig build; node test/kwemu-chrome.mjs [--chrome PATH] [--baseline OLD_ZIG_OUT] [--reps 9]
// --prefix DIR selects the candidate (default zig-out); --only mem,fp selects cases.
// --streams runs a separate set of numeric, hashing and dependent-load loops.
// --matrix rebuilds kbench fp at 512..1024-byte row strides (e.g. --only fp-128).
// ZIG and WASM_OPT override the tools under vendor/toolchain or on PATH.
// Same C sources and inputs, compiled directly to wasm32-wasi and as Linux
// AArch64 ELFs. Time execution (including guest JIT), not loading the images.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { flag, openPage, opt, verbose } from "../web/test/lib.mjs";

const prefix = opt("prefix", "zig-out");
const baseline = opt("baseline");
const reps = Number(opt("reps", 9));
const only = opt("only")?.split(",");
const widths = new Map([64, 72, 80, 88, 96, 104, 112, 120, 128].map(n => [`fp-${n}`, n]));
if (flag("matrix") && flag("streams")) throw new Error("choose either --matrix or --streams");
const suite = flag("matrix") ? [...widths.keys()].map(name => [name, "kbench", "fp"]) :
  flag("streams") ? ["sum", "dot", "norm", "axpy", "hash", "chase"].map(name => [name, "streams", name]) : [
  ["sieve+fib", "bench", "2000000", "3", "27"],
  ...["mem", "fib", "fp", "sha", "interp"].map(name => [name, "kbench", name]),
];
const cases = suite.filter(([name]) => !only || only.includes(name));
if (!Number.isInteger(reps) || reps < 1 || !cases.length) throw new Error("invalid --reps or --only");

function tool(env, name, ...dirs) {
  const exe = process.platform === "win32" ? `${name}.exe` : name;
  const local = join("vendor", "toolchain", ...dirs, exe);
  return process.env[env] ?? (existsSync(local) ? local : exe);
}

function inputs(dir) {
  const sdk = name => "data:text/javascript;base64," + Buffer.from(
    stripTypeScriptTypes(readFileSync(join("js", "core", `${name}.ts`), "utf8"))).toString("base64");
  const data = { jit: sdk("jit"), wasi: sdk("wasi"), guests: {}, harnesses: [] };
  const out = join(dir, "bench.wasm");
  const zig = tool("ZIG", "zig", "zig");
  for (const [label, name] of cases) {
    const width = widths.get(label);
    const key = width ? label : name;
    if (data.guests[key]) continue;
    const src = join("test", "guest", name === "kbench" ? "" : "a64", `${name}.c`);
    const flags = ["-O3", "-std=gnu11", "-fno-vectorize", "-fno-slp-vectorize"];
    const elf = width ? join(dir, "kbench.elf") : join(prefix, "guest", "a64", `${name}.elf`);
    if (width) {
      flags.push(`-DKBENCH_FP_N=${width}`);
      execFileSync(zig, ["cc", "-target", "aarch64-linux-musl", "-mcpu=generic", "-static", ...flags, src, "-o", elf]);
    }
    execFileSync(zig, ["cc", "-target", "wasm32-wasi", ...flags, src, "-o", out]);
    data.guests[key] = {
      wasm: readFileSync(out, "base64"),
      elf: readFileSync(elf, "base64"),
    };
  }
  for (const build of baseline ? [baseline, prefix] : [prefix]) {
    execFileSync(tool("WASM_OPT", "wasm-opt", "binaryen", "bin"), ["-g", "--enable-memory64",
      "--enable-bulk-memory", "--enable-sign-ext", "--enable-nontrapping-float-to-int",
      "--enable-mutable-globals", "--enable-threads", "--memory64-lowering", "--table64-lowering",
      join(build, "bin", "kwemu-harness-jit.wasm"), "-o", out]);
    data.harnesses.push(readFileSync(out, "base64"));
  }
  return data;
}

// Runs entirely in Chrome. Use the SDK's actual feature probes, chaining and
// compile policy. Fresh instances keep one sample's compile-cost feedback
// from changing the JIT threshold for subsequent workloads.
async function measure(data, cases, reps) {
  const { JitHost } = await import(data.jit);
  const { WasiHost, ERRNO } = await import(data.wasi);
  const bytes = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const decoder = new TextDecoder();
  const modules = await Promise.all(data.harnesses.map(s => WebAssembly.compile(bytes(s))));
  for (const guest of Object.values(data.guests)) {
    guest.wasm = await WebAssembly.compile(bytes(guest.wasm));
    guest.elf = bytes(guest.elf);
  }
  function direct({ wasm }, args) {
    let out = "";
    const host = { consoleWrite: (u8, p, n) => { out += decoder.decode(u8.subarray(p, p + n)); } };
    const wasi = new WasiHost(host, { args });
    const { exports } = new WebAssembly.Instance(wasm, { wasi_snapshot_preview1: {
      ...wasi.imports(), fd_fdstat_get: () => ERRNO.NOTSUP, fd_seek: () => ERRNO.NOTSUP,
      proc_exit(code) { throw new Error(`WASI exit ${code}: ${wasi.stderr}`); },
    } });
    host.memory = exports.memory;
    const t0 = performance.now();
    exports._start();
    return { ms: performance.now() - t0, out };
  }
  function emulator(mod, { elf }, args) {
    let out = "", err = "", start, end;
    const jit = new JitHost({ memory: () => ex.memory, memory64: () => false, log: console.error });
    const ex = new WebAssembly.Instance(mod, { unkernel: jit.imports(), env: {
      host_now_ns() {
        end = performance.now();
        start ??= end;
        return end * 1e6;
      },
      host_write(fd, p, n) {
        const s = decoder.decode(new Uint8Array(ex.memory.buffer, Number(p), Number(n)));
        if (fd === 2) err += s; else out += s;
      },
    } }).exports;
    jit.attach(ex);
    const argv = new TextEncoder().encode(args.join("\0") + "\0");
    const ptr = Number(ex.kwh_buf(BigInt(elf.length + argv.length)));
    if (!ptr) throw new Error("guest image too large");
    const buf = new Uint8Array(ex.memory.buffer, ptr);
    buf.set(elf);
    buf.set(argv, elf.length);
    const status = ex.kwh_run(BigInt(elf.length), BigInt(argv.length), 1);
    const insns = /instret=(\d+)/.exec(err)?.[1];
    if (status || !insns || !jit.stats.compiled || jit.stats.failed || jit.stats.refused)
      throw new Error(`kwemu exit ${status}: ${err} ${JSON.stringify(jit.stats)}`);
    return { ms: end - start, out, insns };
  }
  const runs = [direct, ...modules.map(mod => (guest, args) => emulator(mod, guest, args))];
  const results = [];
  for (const [name, ...args] of cases) {
    const guest = data.guests[name] ?? data.guests[args[0]];
    let output, count;
    const times = runs.map(() => []);
    for (let r = 0; r < reps + 2; r++) {
      for (let j = 0; j < runs.length; j++) {
        const i = (j + r) % runs.length;
        const { ms, out, insns } = runs[i](guest, args);
        output ??= out;
        count ??= insns;
        if (!out || out !== output || (insns && count !== insns) || !(ms > 0))
          throw new Error(`${name} variant ${i}: ${out} ${insns} vs ${output} ${count}, ${ms} ms`);
        if (r >= 2) times[i].push(ms);
      }
    }
    results.push({ name, times, output, count });
  }
  return results;
}

const dir = mkdtempSync(join(tmpdir(), "kwemu-bench-"));
let data;
try { data = inputs(dir); }
finally { rmSync(dir, { recursive: true, force: true }); }
const page = await openPage("kwemu");
try {
  const { product } = (await page.send("Browser.getVersion")).result;
  console.log(`${product}, ${cpus()[0].model.trim()}, ${new Date().toISOString().slice(0, 10)}, median ms of ${reps} rotated runs after 2 warmups`);
  const rows = await page.evaluate(`(${measure})(${JSON.stringify(data)}, ${JSON.stringify(cases)}, ${reps})`);
  console.log(["workload", "Wasm", ...(baseline ? ["old ARM", "speedup"] : []), "ARM", "ARM/Wasm", "instret", "output"].join("\t"));
  let gain = 0, gap = 0;
  for (const { name, times, count, output } of rows) {
    if (verbose) console.error(name, times.map(t => t.map(ms => ms.toFixed(1)).join(" ")));
    const medians = times.map(t => {
      t.sort((a, b) => a - b);
      return (t[(reps - 1) >> 1] + t[reps >> 1]) / 2;
    });
    const arm = medians.at(-1);
    gain += Math.log(medians[1] / arm);
    gap += Math.log(arm / medians[0]);
    console.log([name, medians[0].toFixed(2), ...(baseline ? [medians[1].toFixed(2), `${(medians[1] / arm).toFixed(2)}x`] : []),
      arm.toFixed(2), `${(arm / medians[0]).toFixed(2)}x`, count, output.trim().replaceAll("\n", "; ")].join("\t"));
  }
  const mean = sum => Math.exp(sum / rows.length).toFixed(2) + "x";
  console.log(`Geometric mean: ${baseline ? `speedup ${mean(gain)}, ARM/Wasm ${mean(gain + gap)} -> ` : "ARM/Wasm "}${mean(gap)}`);
} finally { await page.close(); }
