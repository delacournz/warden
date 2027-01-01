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
		"warden cloud costs $0.15 per device-minute and $0.10 per Warden Mac minute, billed per second from credit. Top-ups never expire. Local simulators and emulators stay free.",
	lede: "Local simulators and emulators with the warden CLI are free. warden cloud, the hosted devices and Macs you opt into with `warden login`, is pay as you go from prepaid credit, with optional monthly plans.",
	ratePerMinuteUsd: 0.15,
	macRatePerMinuteUsd: 0.1,
	macStoragePerGbMonthUsd: 0.08,
	trialUsd: 2,
	topUpsUsd: [10, 20, 50],
	topUpRangeUsd: { min: 10, max: 500 },
} as const;

export const PRICING_SECTIONS: readonly PricingSection[] = [
	{
		id: "rate",
		title: "$0.15 per device-minute",
		body: [
			"A hosted device is billed per second, from the moment it starts to the moment it stops. Boot time counts. Prices are in US dollars.",
			"Local simulators and emulators run by the warden CLI on your own machine stay free.",
		],
	},
	{
		id: "warden-macs",
		title: "$0.10 per Warden Mac minute",
		body: [
			"A Warden Mac is a hosted Mac your organization shares. It is billed per second while it runs, however many simulators are on it, and stops by itself once nobody uses it: after 2 minutes, unless you set another idle time.",
			"The disk it keeps between runs costs $0.08 per GB a month.",
		],
	},
	{
		id: "plans",
		title: "Plans",
		body: [
			"Free: $0 a month, 1 hosted device and 1 Warden Mac at once, paid from top-ups.",
			"Pro: $29 a month with 120 device-minutes of credit, 3 hosted devices and 1 Warden Mac at once, and 25 GB of relay traffic for your own runners.",
			"Team: $99 a month with 500 device-minutes of credit, 10 hosted devices and 4 Warden Macs at once, and 150 GB of relay traffic for your own runners.",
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
