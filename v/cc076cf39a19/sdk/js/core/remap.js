// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Aditya Salunkhe
// RemapBase: a disk image read through a chunk map. The served file holds the
// image's chunks in another order (the chunks a boot reads first, first);
// the guest still sees the image. The base under it (an HttpBase, its front
// and parts) works in the served file's offsets.

import { HttpBase,                                                      } from "./block.js";

/** Where each chunk of the image is in the served file: `served[g]` is the served chunk of guest chunk `g`. */
                           
	                  
	                    
 

/**
 * Why `map` cannot serve an image of `size` bytes, or null when it can: one
 * entry per chunk, a permutation, and a short last chunk mapped to itself.
 */
export function checkChunkMap(map          , size        )                {
	const cs = map.chunkSize, served = map.served;
	if (!Number.isSafeInteger(cs) || cs <= 0) return `chunk size ${cs} is not a positive integer`;
	const n = Math.ceil(size / cs);
	if (served.length !== n) return `${served.length} entries for an image of ${n} chunks`;
	const at = new Int32Array(n).fill(-1);
	for (let g = 0; g < n; g++) {
		const s = served[g] ;
		if (s >= n) return `entry ${g} is ${s}, past the last chunk ${n - 1}`;
		if (at[s] !== -1) return `served chunk ${s} appears twice (entries ${at[s]} and ${g})`;
		at[s] = g;
	}
	if (size % cs && served[n - 1] !== n - 1) return `the short last chunk ${n - 1} must stay last (it maps to ${served[n - 1]})`;
	return null;
}

/** A DiskBase that reads `inner` (the served file) through a chunk map; the map is checked here. */
export class RemapBase                     {
	         inner          ;
	         #cs        ;
	         #served             ;

	constructor(inner          , map          ) {
		const why = checkChunkMap(map, inner.size);
		if (why) throw new Error(`chunk map: ${why}`);
		this.inner = inner;
		this.#cs = map.chunkSize;
		this.#served = map.served.slice();   // checked: later changes to the caller's array must not reach it
	}

	get size()         {
		return this.inner.size;
	}

	get identity()                     {
		return this.inner.identity;
	}

	/** The inner base's fetch counters (an HttpBase's), for BaseDisk.stats. */
	get stats()                            {
		return (this.inner                             ).stats;
	}

	/** One inner read per run of guest chunks whose served chunks follow each other; synchronous when they all are. */
	read(off        , len        )                           {
		const cs = this.#cs, end = off + len;
		if (off < 0 || len < 0 || end > this.size) throw new RangeError(`read ${off}+${len} is outside the image (${this.size} bytes)`);
		const runs                                                   = [];
		for (let pos = off, g = Math.floor(off / cs); pos < end; g++) {
			const n = Math.min(end, (g + 1) * cs) - pos, from = this.#served[g]  * cs + pos - g * cs;
			const last = runs.at(-1);
			if (last && last.from + last.len === from) last.len += n;
			else runs.push({ at: pos - off, from, len: n });
			pos += n;
		}
		if (!runs.length) return new Uint8Array(0);
		if (runs.length === 1) return this.inner.read(runs[0] .from, len);
		const parts = runs.map((r) => this.inner.read(r.from, r.len));
		const join = (bufs              ) => {
			const out = new Uint8Array(len);
			bufs.forEach((b, i) => out.set(b, runs[i] .at));
			return out;
		};
		return parts.some((p) => p instanceof Promise) ? Promise.all(parts).then(join) : join(parts                );
	}
}

/** The HttpBase of a disk's base: the base itself, or a RemapBase's inner. */
export function httpBaseOf(base          )                       {
	const b = base instanceof RemapBase ? base.inner : base;
	return b instanceof HttpBase ? b : undefined;
}
