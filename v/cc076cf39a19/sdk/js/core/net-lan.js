// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Aditya Salunkhe
// A local network between the phones of one browser: each tab's NetStack
// routes IPv4 packets for the other phones' addresses, the subnet's
// broadcast and multicast over a BroadcastChannel, one message per packet,
// as the guest sent it. Phone n is 10.0.2.(15 + n). A link only sends what
// its own guest sent and only hands on what it receives, so nothing on the
// channel ever answers a message.

/** Phones on one LAN: 10.0.2.15 .. 10.0.2.22, phone n is 10.0.2.(15 + n). */
export const LAN_PEERS = 8;

/** LAN input stops while the guest's frame queue holds this many frames or bytes (a NIC's full ring drops too). */
export const LAN_RX_FRAMES = 1024, LAN_RX_BYTES = 8 * 1024 * 1024;

const LAN_FIRST = 0x0a00020f, SUBNET_BROADCAST = 0x0a0002ff;

/** BroadcastChannel's shape (lanHub()'s channels have it too). */
                             
	                              
	                                                    
	              
 

/** One packet on the LAN: from phone `from` to phone `to`, or to every phone (-1). */
                             
	     
	             
	           
	               
 

/** The phone number of a LAN address (10.0.2.15 .. 10.0.2.22), else null. */
export const lanPeerOf = (ip        )                => {
	const n = (ip >>> 0) - LAN_FIRST;
	return n >= 0 && n < LAN_PEERS ? n : null;
};

/** Whether a packet to `ip` is for every phone: 10.0.2.255, 255.255.255.255 or 224.0.0.0/4. */
export const lanBroadcast = (ip        )          => ip >>> 0 === SUBNET_BROADCAST || ip >>> 0 === 0xffffffff || ip >>> 28 === 14;

/** Phone `n`'s end of the LAN over `channel`. */
export class LanLink {
	         n        ;
	/** Packets for this phone: to `n` or to every phone, from another phone's number `from`. */
	onPacket                                                  = null;
	#channel            ;
	#closed = false;

	constructor(o                                    ) {
		this.n = o.n;
		this.#channel = o.channel;
		o.channel.onmessage = (ev) => this.#take(ev.data);
	}

	/** One IPv4 packet to phone `to`, or to every phone (-1); nothing once closed. */
	send(ip            , to        )       {
		if (this.#closed) return;
		this.#channel.postMessage({ v: 1, from: this.n, to, ip }                     );
	}

	close()       {
		if (this.#closed) return;
		this.#closed = true;
		this.onPacket = null;
		this.#channel.onmessage = null;
		this.#channel.close();
	}

	#take(data         )       {
		const m = data                              ;
		if (typeof m !== "object" || m === null || m.v !== 1 || !(m.ip instanceof Uint8Array)) return;
		const from = m.from;
		if (typeof from !== "number" || !Number.isInteger(from) || from < 0 || from >= LAN_PEERS || from === this.n) return;
		if (m.to !== this.n && m.to !== -1) return;
		this.onPacket?.(m.ip, from);
	}
}

/** In-process channels for tests: what one posts, each other open one gets as a copy on a microtask. */
export function lanHub()                            {
	const open = new Set            ();
	return {
		channel()             {
			const ch             = {
				onmessage: null,
				postMessage(m         )       {
					if (!open.has(ch)) throw new DOMException("the channel is closed", "InvalidStateError");
					for (const to of open) {
						if (to === ch) continue;
						const data = structuredClone(m);
						queueMicrotask(() => { if (open.has(to)) to.onmessage?.({ data }); });
					}
				},
				close()       {
					open.delete(ch);
				},
			};
			open.add(ch);
			return ch;
		},
	};
}
