// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Host side of kwemu's JIT tier (src/emu/jitcore.zig; contract in
// include/kw_emu.h and .agents/kwemu.md).
//
// A kernel whose kwemu is built with the tier (kernel/build.sh does so by
// default) imports three functions from module "unkernel":
//
//   kw_host_jit_caps() -> u32        bit 0 available, bit 1 32-bit memory
//                                    (the lowered vmlinux32.wasm), bit 2 eager
//                                    (tests only; never set here), bit 3
//                                    shared memory, bit 4 the kernel's table
//                                    is offered as env.table
//                                    (always, here), bit 5 the engine
//                                    compiles fixed-width SIMD (v128), bit 6
//                                    its relaxed multiply-adds are fused, bit 7 cheap tail calls,
//                                    bit 8 module format v2, bit 9 chaining, bit 10 wide multiply
//   kw_host_jit_compile(ptr, len, slot, flags) -> i32
//                                    compile the module at ptr (it imports
//                                    env.memory and maybe env.table, exports
//                                    "f") and install "f"
//                                    in table slot `slot`; 0 ok, -1 failed,
//                                    1 ok and compiles cost what they
//                                    should, 2 ok and they are slow (kwemu
//                                    doubles its compile threshold);
//                                    flags bit 0: f(cpu = 0) returns at once
//   kw_host_jit_free(slot)           put the slot's original function back
//
// kwemu owns the slots: a pool of stub functions that are already in the
// kernel's exported __indirect_function_table, so the table never grows.
// Compiling is synchronous (new WebAssembly.Module / Instance); the modules
// are a few KiB. V8 compiles a wasm function only at its first call, which
// would otherwise come from kwemu after the import returned; with flags bit
// 0 the host calls f(0, 0, 0, 0) once (it returns at once), so that this
// compile happens inside the import as well, where other CPUs need not wait
// for this one's TLB flushes (kw_emu.h, "Flushes during a JIT compile").
// A failure returns -1 (kwemu then interprets that block for good) and
// never throws into the kernel. The only reference to a compiled
// module is its table slot, so a free (or the kernel being dropped)
// releases it. A kernel built without the tier never calls these imports.
//
// Released is not collected, though. A compiled module costs the engine
// more memory than the garbage collector sees (JavaScriptCore: about 24 KiB
// per real kwemu module, V8: about 12 KiB), and JavaScriptCore schedules its
// next collection from a heap size that includes the kernel's wasm memory:
// with 512 MiB of RAM it waited for about 3 GB of further allocation, which
// compiling never reaches, so freed modules were never collected. The host
// therefore counts what the engine has collected (a FinalizationRegistry on
// every module) and, while RETAINED_NUDGE or more freed modules are still
// uncollected, allocates a 64 MiB ArrayBuffer on every compile (not on a
// free, which is outside that window) and detaches it at once (transfer(0);
// it is never touched, so it costs about 10-30 us). JavaScriptCore counts
// the allocation towards its next collection, which then reclaims the
// modules. V8 (Chromium) starts a collection only for an allocation about
// as large as the external memory it already has, which includes the
// kernel's wasm memory: with 512 MiB of
// RAM a quiet page reached the refusal limit with 64 and 256 MiB nudges and
// collected at once with 512 MiB. So while nudges see no collection for
// NUDGE_PATIENCE_MS, each one is twice as large (up to NUDGE_MAX; an
// allocation that fails halves it). If an engine still does not collect,
// compiles are refused (-1, kwemu interprets those blocks) while
// RETAINED_LIMIT freed modules are uncollected.

/** JIT counters of one kernel (Kernel.jit.stats). */
                           
	                                                                                            
	                 
	                                                                                                          
	                   
	                                     
	                 
	                                                              
	             
	                                                                   
	                
	                                                                        
	              
	                                                                                 
	               
	                                                                                                    
	                  
	                                                                                                                               
	                     
	                                                    
	              
	                                                                                                
	                  
	                                                                            
	                 
	                                                                
	                    
	                                                                                     
	                 
	                                                                                                
	                
 

/**
 * kwemu's own counters, from a kernel built with -Dkwemu-stats
 * (`kernel/build.sh stats`) that has compiled at least one block.
 */
                             
	                                                         
	               
	   
	                                                                      
	                                                                      
	                                                                       
	                                                  
	   
	                
 

/** JitStats fields in the order of a counter mirror (JitHost.mirror, a secondary CPU's). */
const MIRROR_KEYS = ["compiled", "live", "maxLive", "freed", "failed", "compileMs", "bytes", "collected", "retained",
	"maxRetained", "gcNudges", "refused", "maxCompileMs"]                                               ;
/** Float64 slots of one mirror: enabled, requested, the counters, the emit buffer (0: none yet). */
export const JIT_MIRROR_WORDS = 2 + MIRROR_KEYS.length + 1;

/** The counters a secondary CPU's host mirrored (JitHostOptions.mirror). */
export function jitStatsFromMirror(m              )           {
	const st = { enabled: m[0] === 1, requested: m[1] === 1 }            ;
	MIRROR_KEYS.forEach((k, i) => (st[k] = m[2 + i] ?? 0));
	return st;
}

/** The emit buffer address a mirror recorded (undefined before the first compile). */
export function jitBufFromMirror(m              )                     {
	return m[JIT_MIRROR_WORDS - 1] || undefined;
}

/** Sum of several CPUs' counters (maxima summed too: they are per CPU). */
export function sumJitStats(first          , rest            )           {
	const st = { ...first };
	for (const o of rest) {
		st.enabled ||= o.enabled;
		st.requested ||= o.requested;
		for (const k of MIRROR_KEYS) st[k] = k === "maxCompileMs" ? Math.max(st[k], o[k]) : (st[k] < 0 || o[k] < 0 ? -1 : st[k] + o[k]);
	}
	return st;
}

                                 
	                                                                         
	                  
	                                                                             
	                                 
	                                                                
	                        
	                            
	                                                                                                                    
	                       
	                                                                                                         
	                       
	   
	                                                                      
	                                                                     
	                                                
	   
	                      
 

const CAP_AVAILABLE = 1;
const CAP_MEM32 = 2;
const CAP_SHARED = 8;
/** The kernel's function table is offered to modules as env.table. */
const CAP_TABLE = 16;
/** The engine compiles fixed-width SIMD: kwemu may emit v128 code. */
const CAP_SIMD = 32;
/**
 * A module whose function returns i8x16.popcnt(i8x16.splat(0)): engines
 * without SIMD (V8 on an x86-64 without SSE4.1) do not validate it.
 */
const SIMD_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]);
/** Whether this engine compiles fixed-width SIMD (cap bit 5). */
export function jitSimd()          {
	try {
		return WebAssembly.validate(SIMD_PROBE);
	} catch {
		return false;
	}
}
/** The engine's relaxed_madd/relaxed_nmadd (f32x4, f64x2) are fused: kwemu may emit them for fused multiply-adds. */
const CAP_FMA = 64;
/** A probe function: lane 0 of relaxed op `op` over its three scalar parameters splatted (t: 0x7c f64, 0x7d f32). */
function fmaBody(t        , op        )           {
	const splat = t === 0x7c ? 0x14 : 0x13, lane = t === 0x7c ? 0x21 : 0x1f;
	const b = [0, 0x20, 0, 0xfd, splat, 0x20, 1, 0xfd, splat, 0x20, 2, 0xfd, splat, 0xfd, op, 2, 0xfd, lane, 0, 0x0b];
	return [b.length, ...b];
}
/** Exports a (f64x2.relaxed_madd), b (f64x2.relaxed_nmadd), c (f32x4.relaxed_madd), d (f32x4.relaxed_nmadd). */
const FMA_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 15, 2, 0x60, 3, 0x7c, 0x7c, 0x7c, 1, 0x7c, 0x60, 3, 0x7d, 0x7d, 0x7d, 1, 0x7d,
	3, 5, 4, 0, 0, 1, 1, 7, 17, 4, 1, 97, 0, 0, 1, 98, 0, 1, 1, 99, 0, 2, 1, 100, 0, 3,
	10, 85, 4, ...fmaBody(0x7c, 0x87), ...fmaBody(0x7c, 0x88), ...fmaBody(0x7d, 0x85), ...fmaBody(0x7d, 0x86)]);
                                                        
/**
 * Whether this engine compiles relaxed SIMD and its multiply-adds are fused
 * here (cap bit 6). The spec allows a separate multiply and add (V8 on an
 * x86-64 without FMA3, Safari has no relaxed SIMD at all), so it computes
 * x * x - y with operands whose fused result (2^-54, 2^-24) differs from the
 * unfused one (0).
 */
export function jitFma()          {
	try {
		const { a, b, c, d } = new WebAssembly.Instance(new WebAssembly.Module(FMA_PROBE)).exports                        ;
		const x = 1 + 2 ** -27, y = 1 + 2 ** -26, fx = 1 + 2 ** -12, fy = 1 + 2 ** -11;
		return a (x, x, -y) === 2 ** -54 && b (x, x, y) === -(2 ** -54) && c (fx, fx, -fy) === 2 ** -24 && d (fx, fx, fy) === -(2 ** -24);
	} catch {
		return false;
	}
}
/** Tail calls between kwemu's functions and modules pay on this engine (jitTail()). */
const CAP_TAIL = 128;
/** Regions in module format v2 (one function per cluster of members). */
const CAP_V2 = 256;
/** Compiled code enters the next compiled module itself (needs CAP_TAIL). */
const CAP_CHAIN = 512;
/** A module whose function is `return_call 0`: engines without tail calls do not validate it. */
const TAIL_PROBE = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 18, 0, 11]);
/**
 * Whether tail calls pay on this engine (cap bit 7): it validates them, and
 * it is not JavaScriptCore on a phone or in Bun. Measured with
 * /jit-probe.html on 2026-12-01 (chaining on against off, Perl kernels):
 * Safari 27.2 on an M4 10-16% faster on five of six and none slower; Safari
 * 27.3 on an iPhone 2-11% faster on five but the regex kernel 13% slower
 * (a hop costs 7.5 ns there against 3.3 on the Mac), so phones stay off.
 */
export function jitTail()          {
	const g = globalThis                                                         ;
	const ua = g.navigator?.userAgent ?? "";
	// KW_JIT_TAIL=1 or 0 (a host environment variable, or a global of the same name set before the boot:
	// web/src/jit-probe.ts) answers instead of the engine test, to measure chaining on an engine.
	const pin = (globalThis                            ).KW_JIT_TAIL ?? hostEnv("KW_JIT_TAIL");
	if (pin === "0") return false;
	if (pin !== "1" && (g.Bun !== undefined || (/AppleWebKit/.test(ua) && /Mobile\//.test(ua) && !/Chrome\/|Chromium\/|Edg\/|Firefox\//.test(ua)))) return false;
	try {
		return WebAssembly.validate(TAIL_PROBE);
	} catch {
		return false;
	}
}
/** An environment variable of the host process, where there is one (Node, Deno, Bun). */
function hostEnv(name        )                     {
	return (globalThis                                                              ).process?.env?.[name];
}
/** The engine compiles both i64.mul_wide_s and i64.mul_wide_u: kwemu may emit them for UMULH and SMULH. */
const CAP_WIDE_MUL = 1024;
/** A module whose function runs i64.mul_wide_s and i64.mul_wide_u (wide arithmetic) and drops both results of each. */
const WIDE_MUL_PROBE = new Uint8Array([
	0, 97, 115, 109, 1, 0, 0, 0,
	1, 4, 1, 96, 0, 0,
	3, 2, 1, 0,
	10, 20, 1, 18, 0,
	66, 0, 66, 0, 0xfc, 0x15, 26, 26,
	66, 0, 66, 0, 0xfc, 0x16, 26, 26, 11,
]);
/** Whether this engine compiles Wasm wide multiply (cap bit 10; Node 24 does not). */
export function jitWideMul()          {
	try {
		return WebAssembly.validate(WIDE_MUL_PROBE);
	} catch {
		return false;
	}
}
/** kw_host_jit_compile flags bit 0: f(x, 0, irqp, jl) returns 0 at once. */
const WARM = 1;
/** kwemu's emit buffer is 32 KiB; anything much larger is not from kwemu. */
const MAX_MODULE = 1 << 20;
/** Failure messages logged before going quiet. */
const MAX_LOGGED = 5;
/** Words in kwemu.Stats with -Dkwemu-stats (src/emu/kwemu.zig), and the offset of icount in struct kw_cpu. */
const KWEMU_STATS_WORDS = 11 + 192 + 2 + 192 + 40 + 64 + 3 * 256;
const KW_CPU_ICOUNT = 32;
/**
 * Compile cost (compile, instantiation and first call, in us per KiB of
 * module over all compiles so far) from which kwemu is told that compiles
 * are slow (kw_host_jit_compile returns 2: it doubles its compile threshold,
 * src/emu/jitcore.zig costShift), and below which it is told they are not
 * (1) once they were. An i7-10700K in Node 24 compiles kwemu's modules at
 * 40-50 us/KiB; there 2^17 and 2^18 tie, and with compiles 4x as slow 2^18
 * was 7% faster (test/app-bench.mjs, 2026-12-01). Liftoff alone costs about
 * 53 us/KiB on a Galaxy S21, a desktop's engine about half the i7's.
 */
const COST_SLOW_US_PER_KIB = 68;
const COST_NORMAL_US_PER_KIB = 54;
/** Compiles before the cost is judged (the first ones carry the engine's warm-up). */
const COST_MIN_COMPILES = 64;
/** Uncollected freed modules from which every compile and free prompts a collection. */
const RETAINED_NUDGE = 256;
/** Uncollected freed modules at which compiles are refused until the engine catches up. */
const RETAINED_LIMIT = 2048;
/** Size of one prompt. Untouched and detached at once, so it costs address space only briefly. */
const NUDGE_BYTES = 64 << 20;
/** Largest prompt (the size doubles while prompts do not lead to a collection). */
const NUDGE_MAX = 2 ** 32;
/** Prompts without a collection for this long double the prompt size. */
const NUDGE_PATIENCE_MS = 250;

/** Table index API shared by table64 (BigInt indices) and 32-bit tables. */
                    
	                                 
	                                     
	                                                  
 

                                                                            

export class JitHost {
	         stats          ;
	#opts                ;
	#table                      ;
	#big = false;
	/** slot -> the function it held before its first compile (kwemu's stub). */
	#saved = new Map                 ();
	#logged = 0;
	/** Collected-module counter, or undefined when the engine has no FinalizationRegistry. */
	#fin                                          ;
	#nudgeAt        ;
	#limit        ;
	#nudgeBytes = NUDGE_BYTES;
	/** When, and at which `collected` count, the prompt size was last reconsidered. */
	#nudgeCheckAt = 0;
	#nudgeCheckCollected = 0;
	/** -Dkwemu-stats kernels: the stats-only exports, and the emit buffer of the first compile. */
	#debugStats                                                  ;
	#cpuOfBuf                                       ;
	/** The engine compiles SIMD (asked once, at the first kw_host_jit_caps). */
	#simd                     ;
	/** Its relaxed multiply-adds are fused (asked like #simd). */
	#fma                     ;
	/** The engine has cheap tail calls (asked once, like #simd). */
	#tail                     ;
	/** The engine compiles wide multiply (asked once, like #simd). */
	#wideMul                     ;
	#buf                    ;
	/** The compiles were judged slow (COST_SLOW_US_PER_KIB). */
	#slow = false;

	constructor(opts                ) {
		this.#opts = opts;
		const enabled = opts.enabled !== false && typeof WebAssembly === "object" &&
			typeof WebAssembly.Module === "function" && typeof WebAssembly.Instance === "function";
		const tracked = typeof FinalizationRegistry === "function";
		this.stats = {
			enabled, requested: false, compiled: 0, live: 0, maxLive: 0, freed: 0, failed: 0, compileMs: 0, maxCompileMs: 0, bytes: 0,
			collected: tracked ? 0 : -1, retained: tracked ? 0 : -1, maxRetained: tracked ? 0 : -1, gcNudges: 0, refused: 0,
		};
		if (tracked) this.#fin = new FinalizationRegistry(() => this.#collected());
		this.#nudgeAt = opts.retainedNudge ?? RETAINED_NUDGE;
		this.#limit = opts.retainedLimit ?? RETAINED_LIMIT;
		this.#publish();
	}

	/** Copy the counters to the mirror, if any. */
	#publish()       {
		const m = this.#opts.mirror;
		if (!m) return;
		const st = this.stats;
		m[0] = st.enabled ? 1 : 0;
		m[1] = st.requested ? 1 : 0;
		MIRROR_KEYS.forEach((k, i) => (m[2 + i] = st[k]));
		m[JIT_MIRROR_WORDS - 1] = this.#buf ?? 0;
	}

	/** Bind to the kernel instance's function table; call after instantiation, before _start. */
	attach(exports                     )       {
		const t = exports.__indirect_function_table;
		this.#table = t instanceof WebAssembly.Table ? (t                       ) : undefined;
		this.#big = typeof this.#table?.length === "bigint";
		const ds = exports.kw_debug_stats, cb = exports.kw_debug_cpu_of_jit_buf;
		this.#debugStats = typeof ds === "function" ? (ds                                      ) : undefined;
		this.#cpuOfBuf = typeof cb === "function" ? (cb                           ) : undefined;
		this.#buf = undefined;
	}

	/**
	 * kwemu's counters, if the kernel exports them (-Dkwemu-stats) and has
	 * compiled a block (that is how the cpu is found). It writes the emit
	 * buffer, which is free outside kw_host_jit_compile, so any call from
	 * JavaScript is safe.
	 */
	kwemuStats(of                     = this.#buf)                         {
		if (!this.#debugStats || !this.#cpuOfBuf || this.#buf === undefined || of === undefined) return undefined;
		// `of`: the emit buffer of another CPU (SMP, jitBufFromMirror): its
		// counters are copied through this CPU's buffer, which is free
		// while this host's JavaScript runs.
		const cpu = this.#cpuOfBuf(BigInt(of));
		// The emit buffer (32 KiB) is free between compiles: copy the
		// counters (10152 bytes) into it, then read them.
		this.#debugStats(cpu, BigInt(this.#buf));
		const v = new DataView(this.#opts.memory().buffer);
		const words           = [];
		for (let i = 0; i < KWEMU_STATS_WORDS; i++) words.push(Number(v.getBigUint64(this.#buf + 8 * i, true)));
		return { icount: Number(v.getBigUint64(Number(cpu) + KW_CPU_ICOUNT, true)), words };
	}

	/** The three `unkernel` imports. */
	imports()                          {
		return {
			kw_host_jit_caps: ()         => this.caps(),
			kw_host_jit_compile: (ptr                 , len                 , slot        , flags         )         =>
				this.compile(ptr, len, slot, flags ?? 0),
			kw_host_jit_free: (slot        )       => this.free(slot),
		};
	}

	caps()         {
		this.stats.requested = true;
		this.#publish();
		if (!this.stats.enabled) return 0;
		if (!this.#table) {
			this.#warn("the kernel exports no __indirect_function_table; JIT off");
			return 0;
		}
		// Not `instanceof SharedArrayBuffer`: a page that is not cross-origin
		// isolated has no SharedArrayBuffer global, yet the SMP kernel's
		// memory, which then runs on one CPU, is still shared.
		const shared = !(this.#opts.memory().buffer instanceof ArrayBuffer);
		this.#simd ??= jitSimd();
		this.#fma ??= this.#simd && jitFma();
		this.#tail ??= jitTail();
		this.#wideMul ??= jitWideMul();
		// Chaining between modules (kwemu.md) unless KW_JIT_CHAIN=0; module format v2 only with KW_JIT_V2=1.
		const v2 = hostEnv("KW_JIT_V2") === "1", chain = this.#tail && hostEnv("KW_JIT_CHAIN") !== "0";
		return CAP_AVAILABLE | (this.#opts.memory64() ? 0 : CAP_MEM32) | (shared ? CAP_SHARED : 0) | CAP_TABLE | (this.#simd ? CAP_SIMD : 0) |
			(this.#fma ? CAP_FMA : 0) | (this.#tail ? CAP_TAIL : 0) | (v2 ? CAP_V2 : 0) | (chain ? CAP_CHAIN : 0) | (this.#wideMul ? CAP_WIDE_MUL : 0);
	}

	compile(ptr                 , len                 , slot        , flags = 0)         {
		const st = this.stats;
		if (st.retained >= this.#nudgeAt) this.#nudge();
		if (st.retained >= this.#limit) {
			// Not a failure: the engine has not caught up with collecting yet.
			if (st.refused++ === 0) this.#opts.log?.(`[jit] ${st.retained} freed modules not collected by the engine yet; refusing compiles until it catches up`);
			this.#publish();
			return -1;
		}
		const t0 = performance.now();
		try {
			const table = this.#table;
			if (!st.enabled || !table) throw new Error("JIT not enabled");
			if (!this.#validSlot(slot)) throw new Error(`bad slot ${slot}`);
			const p = Number(ptr), n = Number(len);
			this.#buf ??= p;
			const mem = this.#opts.memory();
			if (!(n > 0 && n <= MAX_MODULE && p >= 0 && p + n <= mem.buffer.byteLength)) throw new Error(`bad module range ${p}+${n}`);
			// The Module constructor copies the bytes, so a view into the
			// kernel's memory is enough, unless the memory is shared (the JS
			// API takes no shared views; V8 accepts them, others need not).
			const view = new Uint8Array(mem.buffer, p, n);
			const module = new WebAssembly.Module(mem.buffer instanceof ArrayBuffer ? view : view.slice());
			const f = new WebAssembly.Instance(module, { env: { memory: mem, table: table                                 } }).exports.f;
			if (typeof f !== "function") throw new Error("the module exports no function f");
			// cpu = 0: f returns at once, after V8 has compiled it (flags bit 0).
			if (flags & WARM) (f                                                                )(0n, 0n, 0n, 0n);
			const idx = this.#big ? BigInt(slot) : slot;
			const prev = table.get(idx);
			table.set(idx, f);
			this.#fin?.register(module, 0);
			// A compile into an installed slot (after a second kw_cpu_init,
			// which forgets slots) replaces it and keeps the original stub.
			if (this.#saved.has(slot)) this.#freed();
			else this.#saved.set(slot, prev);
			st.compiled++;
			st.bytes += n;
			return this.#cost();
		} catch (e) {
			st.failed++;
			this.#warn(`compile into slot ${slot} failed: ${(e         )?.message ?? e}`);
			return -1;
		} finally {
			const ms = performance.now() - t0;
			st.compileMs += ms;
			if (ms > st.maxCompileMs) st.maxCompileMs = ms;
			st.live = this.#saved.size;
			if (st.live > st.maxLive) st.maxLive = st.live;
			this.#publish();
		}
	}

	/**
	 * kw_host_jit_compile's result for a compile that worked: 0 (no opinion)
	 * for the first COST_MIN_COMPILES, then 2 while compiles are slow, else 1
	 * (with hysteresis, so the threshold does not flip on noise), or what
	 * KW_JIT_COST says.
	 */
	#cost()         {
		// KW_JIT_COST=1 or 2 pins the answer (benchmarks on a loaded host).
		const pin = hostEnv("KW_JIT_COST");
		if (pin === "1" || pin === "2") return Number(pin);
		const st = this.stats;
		if (st.compiled < COST_MIN_COMPILES || st.bytes <= 0) return 0;
		const us = (st.compileMs * 1000) / (st.bytes / 1024);
		this.#slow = us >= (this.#slow ? COST_NORMAL_US_PER_KIB : COST_SLOW_US_PER_KIB);
		return this.#slow ? 2 : 1;
	}

	free(slot        )       {
		try {
			const orig = this.#saved.get(slot);
			if (!this.#saved.has(slot) || !this.#table) throw new Error(`free of slot ${slot}, which holds no compiled block`);
			this.#table.set(this.#big ? BigInt(slot) : slot, orig);
			this.#saved.delete(slot);
			this.#freed();
		} catch (e) {
			this.stats.failed++;
			this.#warn((e         )?.message ?? String(e));
		} finally {
			this.stats.live = this.#saved.size;
			this.#publish();
		}
	}

	#freed()       {
		const st = this.stats;
		st.freed++;
		if (!this.#fin) return;
		st.retained = st.freed - st.collected;
		if (st.retained > st.maxRetained) st.maxRetained = st.retained;
	}

	#collected()       {
		const st = this.stats;
		st.collected++;
		// A module replaced without a free is counted as freed, so this
		// never goes below 0; max() guards against the order of callbacks.
		st.retained = Math.max(0, st.freed - st.collected);
		this.#publish();
	}

	/** Make the engine count a large allocation towards its next garbage collection. */
	#nudge()       {
		// Collections are reported asynchronously (finalizers), so judge a
		// size only after a while, never within one burst of compiles.
		const now = performance.now();
		if (this.stats.collected !== this.#nudgeCheckCollected) {
			this.#nudgeCheckCollected = this.stats.collected;
			this.#nudgeCheckAt = now;
		} else if (now - this.#nudgeCheckAt >= NUDGE_PATIENCE_MS) {
			if (this.#nudgeCheckAt > 0 && this.#nudgeBytes < NUDGE_MAX) this.#nudgeBytes *= 2;
			this.#nudgeCheckAt = now;
		}
		try {
			const ab = new ArrayBuffer(this.#nudgeBytes)              ;
			// Detaching frees the backing store now (no mapping waits for
			// the collection); the engine has already counted it.
			ab.transfer?.(0);
			this.stats.gcNudges++;
		} catch {
			// Out of address space (phones): try smaller next time.
			if (this.#nudgeBytes > 1 << 20) this.#nudgeBytes >>= 1;
		}
	}

	/** An existing, non-null table entry that is not slot 0 (the null function). */
	#validSlot(slot        )          {
		const table = this.#table ;
		if (!Number.isInteger(slot) || slot <= 0 || slot >= Number(table.length)) return false;
		return this.#saved.has(slot) || typeof table.get(this.#big ? BigInt(slot) : slot) === "function";
	}

	#warn(msg        )       {
		if (this.#logged >= MAX_LOGGED) return;
		this.#logged++;
		this.#opts.log?.(`[jit] ${msg}${this.#logged === MAX_LOGGED ? " (further JIT messages suppressed)" : ""}`);
	}
}
