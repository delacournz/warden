import { z } from "zod";
import { versionOf } from "./common.schema";

const base = { schemaVersion: versionOf("warden.host.bootstrap") };

/** `warden host bootstrap --json`, whether it worked (`serving`, exit 0) or not (one exit code per other status). */
export const hostBootstrapSchema = z.discriminatedUnion("status", [
	z.strictObject({
		...base,
		status: z.literal("serving"),
		/** the machine had a working enrollment: the code given now was not used */
		alreadyEnrolled: z.boolean(),
		hostId: z.string(),
		organizationId: z.string(),
		service: z.strictObject({
			label: z.string(),
			pid: z.number(),
			/** what the long-lived runner runs with, as its service file has it */
			environment: z.record(z.string(), z.string()),
		}),
	}),
	z.strictObject({
		...base,
		status: z.enum([
			"code-refused",
			"api-unavailable",
			"relay-unavailable",
			"relay-refused",
			"service-failed",
			"failed",
		]),
		message: z.string(),
	}),
]);

export type HostBootstrapJson = z.infer<typeof hostBootstrapSchema>;
