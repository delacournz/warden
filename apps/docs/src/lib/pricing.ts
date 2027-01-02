import { termsRoute } from "./shared";

/**
 * The pricing page, as data. Inline code and links use the two marks
 * `rich-text.tsx` renders.
 */
export type PricingSection = {
	id: string;
	title: string;
	body: readonly string[];
};

export const PRICING = {
	title: "Pricing",
	description:
		"warden cloud costs $0.10 per device-minute and $0.10 per Warden Mac minute, billed per second from credit. Top-ups never expire. Local simulators and emulators stay free.",
	lede: "Local simulators and emulators with the warden CLI are free. warden cloud, the hosted devices and Macs you opt into with `warden login`, is pay as you go from prepaid credit, with optional monthly plans.",
	ratePerMinuteUsd: 0.1,
	macRatePerMinuteUsd: 0.1,
	macStoragePerGbMonthUsd: 0.08,
	trialUsd: 2,
	topUpsUsd: [10, 20, 50],
	topUpRangeUsd: { min: 10, max: 500 },
} as const;

export const PRICING_SECTIONS: readonly PricingSection[] = [
	{
		id: "rate",
		title: "$0.10 per device-minute",
		body: [
			"A hosted device is billed per second, from the moment it starts to the moment it stops. Boot time counts. Prices are in US dollars.",
			"Local simulators and emulators run by the warden CLI on your own machine stay free.",
		],
	},
	{
		id: "warden-macs",
		title: "$0.10 per Warden Mac minute",
		body: [
			"A Warden Mac is a hosted Mac your organization shares. It is billed per second while it runs, boot and idle time included, however many simulators are on it. A start that never comes online is not charged.",
			"It stops by itself once nobody uses it: after 2 minutes, unless an owner or admin sets another idle time (1 to 60 minutes). It then takes about 2 more minutes to stop, and you pay for that time too.",
			"The disk it keeps between runs costs $0.08 per GB a month. A disk is deleted after 30 days without a start. Saved disks beyond your plan's Warden Mac limit are deleted too, oldest first.",
		],
	},
	{
		id: "plans",
		title: "Plans",
		body: [
			"Free: $0 a month, 1 hosted device and 1 Warden Mac at once, paid from top-ups.",
			"Pro: $29 a month with 120 device-minutes of credit ($12), 3 hosted devices and 1 Warden Mac at once, and 25 GB of relay traffic for your own runners.",
			"Team: $99 a month with 500 device-minutes of credit ($50), 10 hosted devices and 4 Warden Macs at once, and 150 GB of relay traffic for your own runners.",
			"Hosted devices and Warden Macs share your organization's device slots, so you may not reach both limits at the same time.",
			"Included credit is one balance. Hosted devices and Warden Macs draw from it, and so does relay traffic past your allowance.",
			"Included credit and traffic reset each month and do not roll over. Past the included traffic, the relay costs $0.10 per GB from credit.",
			"Your own runners have no per-minute charge. Without a plan you can add up to 3, reached over Tailscale; Pro and Team raise that to 50 and can reach them through our relay.",
		],
	},
	{
		id: "free-trial",
		title: "$2 free trial credit",
		body: [
			"A new organization gets $2 of credit to try warden cloud. The trial is one per person, so it needs `warden login` on a machine and a GitHub account at least 30 days old.",
			"It is not granted on a machine that has already been used for a trial. A younger GitHub account still works with paid credit.",
		],
	},
	{
		id: "top-ups",
		title: "Prepaid top-ups",
		body: [
			"Top up with $10, $20 or $50, or a custom amount from $10 to $500, through Stripe Checkout. A $20 top-up adds $20 of credit. An organization's first top-up of $15 or more adds $5 on top, once.",
			"Credit you top up never expires. When your credit runs out, your hosted devices stop, with a warning about 2 minutes before.",
		],
	},
	{
		id: "example",
		title: "A worked example",
		body: [
			"A Pro organization starts its month with $12 of included credit.",
			"Its Warden Mac is on for 20 minutes, boot and idle time included: $2.00. A hosted emulator runs for 10 minutes: $2.00. $20 of the included credit is left, and it lapses at the end of the month.",
			"With the default idle time, a Warden Mac stays on for about 4 minutes after its last simulator is released: 2 idle and about 2 to stop, or about $0.40.",
		],
	},
	{
		id: "billing-questions",
		title: "Billing questions",
		body: [
			"Does credit expire? Credit you top up never expires. Plan credit resets each month. Trial credit has no cash value.",
			"When is the balance low? When it covers less than 2 minutes for each running hosted device plus 5 minutes for each running Warden Mac. A hosted device's heartbeat warns you, and warden sends your organization one low-balance email.",
			"What happens at zero? warden cloud stops your hosted devices and Warden Macs.",
			"How much do you need to start a Warden Mac? 10 minutes of credit for each Warden Mac already running, plus 10 for the new one.",
			"What suspends an account? A payment that is disputed or charged back takes that amount from your balance and stops your devices. Abuse, fraud or trial farming can close an account: see the terms.",
		],
	},
	{
		id: "tax",
		title: "Tax",
		body: [
			"Prices exclude tax. Customers in New Zealand pay 15% GST on top. Overseas businesses are zero-rated, and we collect your tax ID at checkout.",
		],
	},
	{
		id: "commands",
		title: "From the command line",
		body: [
			"`warden billing` shows your balance, the rate, roughly how many minutes are left, your trial and the newest ledger entries.",
			"`warden billing --top-up [amount]` opens Stripe Checkout for a top-up.",
			"`warden whoami` shows who you are logged in as, your organization and its balance.",
		],
	},
	{
		id: "terms",
		title: "Terms",
		body: [`warden cloud is for businesses and is prepaid. Read the full [terms of service](${termsRoute}).`],
	},
];
