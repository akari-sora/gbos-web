// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The browser device kinds (core/devices.ts): the persistent "data" disk
// in IndexedDB or OPFS and "http" disks whose overlay is saved in IndexedDB
// (`persist`; a readOnly one has no overlay). Used by the web platform on
// the page's thread and by the kernel worker (web-worker-entry.ts);
// IndexedDB exists in both, an OPFS data disk only in the worker.
//
// "data" behaves like the page's attachDataDisk() (web/src/data.ts) once
// the caller has decided the mode: "persistent" opens the store (seeding
// it from the template on first use), and a store that cannot be used (a
// saved disk of another format, IndexedDB or OPFS refusing, an OPFS disk
// another worker still holds) gives a fresh disk in memory with a notice
// saying why; nothing is cleared. The one-tab lock is the caller's: it
// passes mode "snapshot" when another tab holds it (IndexedDB only; with
// OPFS it attaches no data disk then).

import { BaseDisk, CowDisk, HttpBase } from "../core/block.js";
import { bundledBoot } from "../core/kernel.js";
import { coreDevices, extendDevices,                                                                                                      } from "../core/devices.js";
import { IdbStore, openDataDisk } from "./disk.js";
import { openOpfsFile, opfsFrontReader } from "./opfs.js";
import { RemapBase } from "../core/remap.js";

export const webDevices                 = extendDevices(coreDevices, {
	disks: {
		async http(spec              , ctx               ) {
			const front = spec.front ? await opfsFrontReader(spec.front.opfs, spec.front.bytes) : null;
			if (spec.front && !front) ctx.log(`[host] front ${spec.front.opfs}: none`);
			const opts = { chunkSize: spec.chunkSize, prefetch: spec.prefetch, readAhead: spec.readAhead, httpCache: spec.httpCache, front: front ?? undefined, onRefused: ctx.onRefused, log: ctx.log };
			const http = await HttpBase.open(spec.url, spec.readOnly ? { ...opts, strict: true } : opts);
			// Each part must start where the one before ends: the first that fails ends the list.
			for (const [i, part] of front ? (spec.parts ?? []).entries() : []) {
				const reader = await opfsFrontReader(part.opfs, part.bytes);
				if (!reader) ctx.log(`[host] part ${i} ${part.opfs}: none`);
				else if (http.extendFront(reader, part.offset)) {
					ctx.log(`[host] ${spec.url}: front extended by ${part.bytes} bytes at ${part.offset}`);
					continue;
				}
				break;
			}
			// The front and parts are offsets in the served file: the chunk map goes on top of them.
			const base = spec.remap ? new RemapBase(http, { chunkSize: spec.remap.chunkSize, served: Uint32Array.from(spec.remap.served) }) : http;
			if (spec.readOnly) return new BaseDisk(base);
			const store = spec.persist && typeof indexedDB !== "undefined" ? new IdbStore(spec.persist, { log: ctx.log }) : null;
			return new CowDisk(base, { store, log: ctx.log, onError: (e) => ctx.onDiskError(ctx.index, e) }).open({ onMismatch: "clear" });
		},
		async "opfs-file"(spec                  ) {
			const f = await openOpfsFile(spec.path), held = f.getSize(), map = spec.map ?? [[0, held, 0]], size = spec.map ? spec.size ?? 0 : held;
			for (const [at, n, from] of map) if (!(at >= 0 && n >= 0 && from >= 0 && at + n <= size && from + n <= held)) throw new Error(`${spec.path}: a part of ${n} bytes at ${at} is not in the file (${held} bytes)`);
			return new BaseDisk({
				size, identity: `opfs ${spec.path} ${spec.stamp}`,
				read(off        , len        ) {
					const b = new Uint8Array(len);
					for (const [at, n, from] of map) {
						const a = Math.max(off, at), e = Math.min(off + len, at + n);
						if (a < e && f.read(b.subarray(a - off, e - off), { at: from + a - at }) !== e - a) throw new Error(`${spec.path}: short read at ${a}`);
					}
					return b;
				},
			});
		},
		async data(spec              , ctx               ) {
			const template = spec.template === "bundled" ? bundledBoot(ctx.module).datadisk : spec.template;
			if (!template) throw new Error("no template (the kernel has no unkernel.datadisk section)");
			const common = { template, name: spec.name, version: spec.version, instance: spec.instance, size: spec.size, log: ctx.log };
			const opfs = spec.backend === "opfs";
			if (spec.mode === "snapshot") {
				if (opfs) throw new Error("the OPFS data disk has no snapshot mode");
				return openDataDisk({ ...common, mode: "snapshot", snapshotLimit: spec.snapshotLimit });
			}
			try {
				return await openDataDisk({ ...common, backend: opfs ? "opfs" : "idb", onError: (e) => ctx.onDiskError(ctx.index, e) });
			} catch (e) {
				const err = e         ;
				ctx.log(`[host] data disk: not attached persistently: ${err.name}: ${err.message}`);
				// Memory only, from the template (never a copy of an OPFS disk: that is the other holder's).
				const disk = await openDataDisk({ ...common, mode: "snapshot", snapshotLimit: opfs ? -1 : 0 });
				const why = err.name === "DataDiskFormatError" || err.name === "DiskInUseError" || err.name === "OpfsUnavailableError" ? err.message
					: `${opfs ? "OPFS" : "IndexedDB"} failed (${err.name}: ${err.message})`;
				disk.notice = `${why}; this tab's /data is a fresh disk in memory (changes are not saved)`;
				return disk;
			}
		},
	},
});
