import { describe, expect, it } from "bun:test";
import { SocketWriter } from "@oh-my-pi/pi-coding-agent/hostlink/writer";

class FakeSocket {
	readonly accepted: Array<number | undefined>;
	readonly written: string[] = [];
	ended = false;
	endThrows = false;
	timeoutThrows = false;
	timeouts: number[] = [];

	constructor(accepted: Array<number | undefined> = []) {
		this.accepted = [...accepted];
	}

	write(data: Uint8Array | string): number {
		const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
		const limit = this.accepted.shift();
		if (limit === -1) return -1;
		const accepted = limit === undefined ? text.length : Math.min(limit, text.length);
		this.written.push(text.slice(0, accepted));
		return accepted;
	}

	end(): void {
		this.ended = true;
		if (this.endThrows) throw new Error("end");
	}

	timeout(seconds: number): void {
		this.timeouts.push(seconds);
		if (this.timeoutThrows) throw new Error("timeout");
	}
}

function writer(socket: FakeSocket) {
	const failures: number[] = [];
	const instance = new SocketWriter(socket as unknown as Bun.Socket, () => failures.push(1));
	return { instance, failures };
}

describe("hostlink socket writer", () => {
	it("writes whole frames in order", () => {
		const socket = new FakeSocket();
		const { instance } = writer(socket);
		instance.write("one\n");
		instance.write("two\n");
		expect(socket.written.join("")).toBe("one\ntwo\n");
	});

	it("keeps a partial write and flushes the remainder on drain", () => {
		const socket = new FakeSocket([3]);
		const { instance } = writer(socket);
		instance.write("abcdef\n");
		expect(socket.written.join("")).toBe("abc");
		instance.drain();
		expect(socket.written.join("")).toBe("abcdef\n");
	});

	it("drains queued frames across several partial writes", () => {
		const socket = new FakeSocket([2, 2, undefined]);
		const { instance } = writer(socket);
		instance.write("abcd\n");
		instance.drain();
		instance.drain();
		expect(socket.written.join("")).toBe("abcd\n");
	});

	it("arms the close timeout, flushes, then ends", () => {
		const socket = new FakeSocket([2]);
		const { instance } = writer(socket);
		instance.write("abcd\n");
		instance.end();
		expect(socket.timeouts).toEqual([1]);
		expect(socket.written.join("")).toBe("abcd\n");
		expect(socket.ended).toBe(true);
		instance.end();
		expect(socket.ended).toBe(true);
	});

	it("ends even when the runtime has no timeout or end throws", () => {
		const socket = new FakeSocket();
		socket.timeoutThrows = true;
		socket.endThrows = true;
		const { instance } = writer(socket);
		expect(() => instance.end()).not.toThrow();
		expect(socket.ended).toBe(true);
	});

	it("reports one write failure, drops the queue, and stops writing", () => {
		const socket = new FakeSocket([-1]);
		const { instance, failures } = writer(socket);
		instance.write("lost\n");
		expect(failures).toHaveLength(1);
		expect(socket.ended).toBe(true);
		instance.write("ignored\n");
		instance.drain();
		instance.end();
		expect(socket.written).toEqual([]);
		expect(failures).toHaveLength(1);
	});

	it("ignores writes after end and does not end twice", () => {
		const socket = new FakeSocket();
		const { instance } = writer(socket);
		instance.end();
		instance.write("late\n");
		expect(socket.written).toEqual([]);
		expect(socket.ended).toBe(true);
	});
});
