import { defineCommand } from "../command";
import { warn } from "../output";

export const farReleaseCommand = defineCommand({
	name: "__far-release",
	summary: "release expired leases on hosts and hosted devices there, in the background after a claim (internal)",
	hidden: true,
	register: (cmd, ctx, done) => {
		cmd.action(async () => {
			const { releaseExpiredElsewhere } = await import("../far-release");
			for (const line of await releaseExpiredElsewhere(ctx)) warn(ctx, line);
			done(0);
		});
	},
});
