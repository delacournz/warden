import {
	decodeControl,
	encodeControl,
	encodeData,
	HOST_CAPS,
	RELAY_CLOSE,
	RELAY_PROTO,
	type RelayControl,
	STREAM,
} from "./relay-protocol";
import { type Connect, type UplinkSocket, uplinkUrl, webSocketConnect } from "./uplink";

/**
 * Does the relay accept the credential an enrollment code was just traded for? One short uplink, before the service
 * starts its own (a second uplink would end the first for good, 4409). The relay takes the socket first and refuses a
 * bad credential after, so an open socket proves nothing; it sends `policy` only once the credential has passed, so
 * that frame is the proof.
 */

export type CredentialVerdict =
	| { kind: "accepted" }
	/** the relay said no: this credential will never work */
	| { kind: "refused"; code: number }
	/** no answer either way (network, a relay restarting): the credential may well be good */
	| { kind: "unconfirmed"; why: string };

export type VerifyOptions = {
	relayUrl: string;
	credential: string;
	/** what `hello` says about this host */
	hello: { version: string; os: string; arch: string };
	connect?: Connect;
	timeoutMs?: number;
};

const VERIFY_TIMEOUT_MS = 15_000;
const NORMAL_CLOSE = 1000;
const REFUSED_CODES: readonly number[] = [RELAY_CLOSE.tokenRefused, RELAY_CLOSE.tokenRevoked];

function refuseCommand(socket: UplinkSocket, ch: number): void {
	const reason = "warden host enroll: refused: this runner is still being set up, try again shortly\n";
	socket.send(encodeData(STREAM.stderr, ch, new TextEncoder().encode(reason)));
	socket.send(encodeControl({ t: "exit", ch, code: 2 }));
}

export function verifyCredential(o: VerifyOptions): Promise<CredentialVerdict> {
	const timeoutMs = o.timeoutMs ?? VERIFY_TIMEOUT_MS;
	return new Promise((resolve) => {
		let socket: UplinkSocket;
		try {
			socket = (o.connect ?? webSocketConnect)(uplinkUrl(o.relayUrl), { Authorization: `Bearer ${o.credential}` });
		} catch {
			// the error's text is dropped: it may quote the header
			resolve({ kind: "unconfirmed", why: "could not open a connection to the relay" });
			return;
		}
		let settled = false;
		const settle = (verdict: CredentialVerdict) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(verdict);
		};
		const finish = (verdict: CredentialVerdict) => {
			settle(verdict);
			socket.close(NORMAL_CLOSE, "checked");
		};
		const timer = setTimeout(
			() => finish({ kind: "unconfirmed", why: `no answer from the relay in ${Math.ceil(timeoutMs / 1000)} s` }),
			timeoutMs
		);
		const onControl = (frame: RelayControl | undefined) => {
			if (frame?.t === "policy") finish({ kind: "accepted" });
			else if (frame?.t === "open" && frame.ch !== undefined) refuseCommand(socket, frame.ch);
		};
		socket.on({
			open: () => socket.send(encodeControl({ t: "hello", proto: RELAY_PROTO, ...o.hello, caps: [...HOST_CAPS] })),
			message: (data) => {
				if (!settled && typeof data === "string") onControl(decodeControl(data));
			},
			close: (code) =>
				settle(
					REFUSED_CODES.includes(code)
						? { kind: "refused", code }
						: { kind: "unconfirmed", why: `the relay connection closed (${code})` }
				),
		});
	});
}
