import type { AsyncResult } from "@delacour/warden-types/result";
import { err, ok } from "@delacour/warden-types/result";

export type UnitReader = { data(bytes: Uint8Array): void; end(): void };

/** Connects to a stream's access unit socket; `end` is called once, when the other side closed it. */
export type ConnectUnits = (path: string, reader: UnitReader) => AsyncResult<{ close(): void }>;

export const connectUnitSocket: ConnectUnits = async (path, reader) => {
	let over = false;
	const end = () => {
		if (over) return;
		over = true;
		reader.end();
	};
	try {
		const socket = await Bun.connect({
			unix: path,
			socket: { data: (_socket, bytes) => reader.data(bytes), close: end, error: end },
		});
		return ok({
			close: () => {
				over = true;
				socket.end();
			},
		});
	} catch (error) {
		return err(error);
	}
};
