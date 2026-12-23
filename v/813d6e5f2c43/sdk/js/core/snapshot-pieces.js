// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Aditya Salunkhe
// The pieces format (format 2) of a snapshot: its memory in pieces that are
// made and read on their own, so that a pool of workers can compress a save
// in parallel and unpack it in parallel into one memory.
//
// The head is the format-1 file (snapshot.ts, encodeSnapshot) without memory
// chunks: its header has `version: 3`, so that a format-1 decoder refuses it
// by its version, `chunks: 0`, and `pieces`, their count. A piece is the
// format-1 chunk records (a u32 chunk index, then 64 KiB) of the non-zero
// chunks of one range of chunks (pieceRanges), in order, and nothing else: a
// piece has no header, so whatever stores it keeps its range and a hash
// beside it. An in-place snapshot's free pages (KernelSnapshot.freePages)
// are written as zeros, as a copied snapshot has them, and a chunk with
// nothing but zeros and free pages is left out.

import { CHUNK, CHUNK_RECORD, PAGE, decodeFileStart, encodeFileParts, encodeFileStart, readChunkRecord, writeChunkRecord,                     } from "./snapshot.js";
import { isZeroBytes } from "./zero-scan.js";

/** Chunks per piece: 32 MiB of memory, so a 2 GiB machine makes 64 pieces for a pool of workers to share. */
export const PIECE_CHUNKS = 512;

/** The header version of a head (versions 1 and 2 are format 1's). */
const HEAD_VERSION = 3;

/** The pages of a chunk; one bit each in a chunk's free mask. */
const CHUNK_PAGES = CHUNK / PAGE;
const ALL_FREE = 2 ** CHUNK_PAGES - 1;

/** The chunks of one piece: chunk indexes from `first` up to `end` (not included). */
                             
	              
	            
 

/** The pieces of a memory of `memoryBytes`: contiguous ranges of `pieceChunks` chunks (the last may be shorter), in order, covering every chunk. */
export function pieceRanges(memoryBytes        , pieceChunks = PIECE_CHUNKS)               {
	if (!Number.isSafeInteger(memoryBytes) || memoryBytes < 0 || memoryBytes % CHUNK) throw new Error(`snapshot: bad memoryBytes ${memoryBytes}`);
	if (!Number.isSafeInteger(pieceChunks) || pieceChunks < 1) throw new Error(`snapshot: bad pieceChunks ${pieceChunks}`);
	const chunks = memoryBytes / CHUNK, out               = [];
	for (let first = 0; first < chunks; first += pieceChunks) out.push({ first, end: Math.min(first + pieceChunks, chunks) });
	return out;
}

/** The head of `s` in `pieces` pieces: the format-1 file of `s` without memory chunks, header version 3. */
export function encodeHead(s                , pieces        )             {
	checkHeadOf(s, pieces);
	return encodeFileStart(s, 0, { version: HEAD_VERSION, pieces }).out;
}

/**
 * The head of `s` in `pieces` pieces (encodeHead's bytes) as parts, in
 * order: its start, then the gpu bytes (s.gpu itself, not a copy), so that
 * a stream can gzip it without a second copy of the gpu bytes.
 */
export function headParts(s                , pieces        )               {
	checkHeadOf(s, pieces);
	const { prefix, gpu } = encodeFileParts(s, 0, { version: HEAD_VERSION, pieces });
	return gpu ? [prefix, gpu] : [prefix];
}

function checkHeadOf(s                , pieces        )       {
	const mem = s.memory;
	if (mem.byteLength % CHUNK || mem.byteOffset % 4) throw new Error("snapshot memory must be whole 64 KiB pages");
	if (!Number.isSafeInteger(pieces) || pieces < 1 || pieces > mem.byteLength / CHUNK) throw new Error(`snapshot: bad pieces ${pieces}`);
}

/**
 * Read a head (encodeHead): the snapshot without its memory (and without
 * free pages: the pieces have them as zeros), the memory's size and the
 * number of pieces. Throws on another version, or bytes it does not account
 * for (a head cut short, or anything after it).
 */
export function decodeHead(bytes            )                                                                                    {
	const { h, snapshot, at } = decodeFileStart(bytes, [HEAD_VERSION]);
	if (at !== bytes.length) throw new Error(`snapshot: a head of ${bytes.length} bytes, its header accounts for ${at}`);
	const memoryBytes         = h.memoryBytes;
	if (!Number.isSafeInteger(h.pieces) || h.pieces < 1 || h.pieces > memoryBytes / CHUNK) throw new Error(`snapshot: bad pieces ${h.pieces}`);
	return { snapshot, memoryBytes, pieces: h.pieces };
}

/** The pages of chunk `c` that `free` (a free-page map, or null: none) marks free, bit i for the chunk's i-th page. */
function freeMask(free                   , c        )         {
	if (!free) return 0;
	const at = c * (CHUNK_PAGES / 8);
	let mask = 0;
	for (let i = 0; i < CHUNK_PAGES / 8; i++) mask |= (free[at + i] ?? 0) << (8 * i);
	return mask;
}

/** Whether chunk `c` of `mem` is zero in every page `freeMask` does not mark. */
function zeroBut(mem            , c        , freeMask        )          {
	if (!freeMask) return isZeroBytes(mem, c * CHUNK, CHUNK);
	for (let i = 0; i < CHUNK_PAGES; i++) if (!((freeMask >> i) & 1) && !isZeroBytes(mem, c * CHUNK + i * PAGE, PAGE)) return false;
	return true;
}

/** Throw unless `r` is a range of whole chunks of `memory`. */
export function checkRange(memory            , r            )       {
	if (!Number.isSafeInteger(r.first) || !Number.isSafeInteger(r.end) || r.first < 0 || r.first > r.end || r.end * CHUNK > memory.byteLength)
		throw new Error(`snapshot: piece ${r.first}-${r.end} is outside the memory's ${Math.floor(memory.byteLength / CHUNK)} chunks`);
}

/**
 * The piece of range `r` of `memory`: the chunk records of its chunks that
 * are not zero, in order, the pages `freePages` marks (one bit per 4 KiB
 * page, least significant bit first; null: none) written as zeros; a chunk
 * that is all free, or zero but for its free pages, is left out.
 */
export function encodePiece(memory            , freePages                   , r            )             {
	checkRange(memory, r);
	const kept           = [], masks           = [];
	for (let c = r.first; c < r.end; c++) {
		const mask = freeMask(freePages, c);
		if (mask === ALL_FREE || zeroBut(memory, c, mask)) continue;
		kept.push(c);
		masks.push(mask);
	}
	const out = new Uint8Array(kept.length * CHUNK_RECORD);
	for (let i = 0, at = 0; i < kept.length; i++) at = writeChunkRecord(out, at, memory, kept[i] , masks[i] );
	return out;
}

/**
 * The piece of range `r` of `memory` (encodePiece's bytes) a slice at a
 * time, written into `out`, which is reused: each step fills it with the
 * next whole records that fit (at least one must) and yields their length.
 * Write each slice away before the next step. A piece is made this way
 * without a buffer of its own size.
 */
export function* pieceSlices(memory            , freePages                   , r            , out            )                                {
	checkRange(memory, r);
	if (out.length < CHUNK_RECORD) throw new Error(`snapshot: a slice of ${out.length} bytes holds no chunk record`);
	let at = 0;
	for (let c = r.first; c < r.end; c++) {
		const mask = freeMask(freePages, c);
		if (mask === ALL_FREE || zeroBut(memory, c, mask)) continue;
		// The free pages are zero in the record; `out` may hold an older slice there.
		for (let i = 0; mask && i < CHUNK_PAGES; i++) if ((mask >> i) & 1) out.fill(0, at + 4 + i * PAGE, at + 4 + (i + 1) * PAGE);
		at = writeChunkRecord(out, at, memory, c, mask);
		if (at + CHUNK_RECORD > out.length) {
			yield at;
			at = 0;
		}
	}
	if (at) yield at;
}

/**
 * Write the chunk records of a piece of range `r` (encodePiece) to their
 * places in `memory` (whose other chunks it leaves as they are), marking
 * each chunk written in `used` (a used-chunk map of `memory`, one byte per
 * chunk) when given; returns how many there were. Throws on a chunk outside
 * `r`, or bytes that are not whole records (one cut short, or bytes past
 * the last).
 */
export function decodePieceInto(memory            , raw            , r            , used             )         {
	checkRange(memory, r);
	if (used && used.length !== Math.ceil(memory.byteLength / CHUNK))
		throw new Error(`snapshot: a used-chunk map of ${used.length} bytes for a memory of ${Math.ceil(memory.byteLength / CHUNK)} chunks`);
	if (raw.length % CHUNK_RECORD)
		throw new Error(`snapshot: piece ${r.first}-${r.end} of ${raw.length} bytes is not whole chunk records (one cut short, or bytes past the last)`);
	let n = 0;
	for (let at = 0; at < raw.length; at += CHUNK_RECORD, n++) {
		const { index, data } = readChunkRecord(raw, at);
		if (index < r.first || index >= r.end) throw new Error(`snapshot: chunk ${index} is outside its piece ${r.first}-${r.end}`);
		memory.set(data, index * CHUNK);
		if (used) used[index] = 1;
	}
	return n;
}

/** The snapshot of a head (decodeHead) and the memory its pieces were decoded into. */
export function snapshotOf(head                               , memory            )                 {
	if (memory.byteLength !== head.memoryBytes) throw new Error(`snapshot: a memory of ${memory.byteLength} bytes for a head of ${head.memoryBytes}`);
	return { ...head.snapshot, memory };
}
