/**
 * The fixed set of label values this labeller can issue.
 *
 * Label values are never minted from probe data: a server's `_health`
 * string is untrusted input, and every value needs a definition in the
 * `app.bsky.labeler.service` record. Software that names itself but isn't
 * listed here gets `pds-other`.
 *
 * Adding software means adding it here *and* republishing the service record
 * (`pnpm publish-service`).
 */
export interface LabelDefinition {
	/** Label value. Lowercase ASCII letters and hyphens only. */
	value: string;
	/** Display name shown in clients. */
	name: string;
	description: string;
}

export const LABELS = {
	tranquil: {
		value: "pds-tranquil",
		name: "Tranquil PDS",
		description: "Account hosted on a Tranquil PDS.",
	},
	knot: {
		value: "pds-knot",
		name: "Tangled knot",
		description: "Account hosted on a Tangled knot server.",
	},
	cirrus: {
		value: "pds-cirrus",
		name: "Cirrus PDS",
		description: "Account hosted on a Cirrus PDS (Cloudflare Workers).",
	},
	cocoon: {
		value: "pds-cocoon",
		name: "Cocoon PDS",
		description: "Account hosted on a Cocoon PDS.",
	},
	rsky: {
		value: "pds-rsky",
		name: "rsky PDS",
		description: "Account hosted on an rsky PDS.",
	},
	vlpds: {
		value: "pds-vlpds",
		name: "vlpds",
		description: "Account hosted on a vlpds server.",
	},
	custos: {
		value: "pds-custos",
		name: "Custos PDS",
		description: "Account hosted on a Custos PDS.",
	},
	clojure: {
		value: "pds-clojure",
		name: "clojure-pds",
		description: "Account hosted on a clojure-pds server.",
	},
	pegasus: {
		value: "pds-pegasus",
		name: "Pegasus PDS",
		description: "Account hosted on a Pegasus PDS.",
	},
	millipds: {
		value: "pds-millipds",
		name: "millipds",
		description: "Account hosted on a millipds server.",
	},
	streamplace: {
		value: "pds-streamplace",
		name: "Streamplace",
		description: "Account hosted on a Streamplace server.",
	},
	tidepool: {
		value: "pds-tidepool",
		name: "Tidepool",
		description: "Account hosted on a Tidepool server.",
	},
	concrnt: {
		value: "pds-concrnt",
		name: "Concrnt bridge",
		description: "Account bridged from Concrnt.",
	},
	socialweb: {
		value: "pds-socialweb",
		name: "socialweb.coop bridge",
		description: "Account hosted on a socialweb-pds server.",
	},
	bridged: {
		value: "bridged",
		name: "Bridged",
		description: "Account bridged into atproto by Bridgy Fed.",
	},
	other: {
		value: "pds-other",
		name: "Other PDS",
		description:
			"Account hosted on PDS software that identifies itself but isn't on this labeller's list yet.",
	},
} as const satisfies Record<string, LabelDefinition>;

export type SoftwareKey = keyof typeof LABELS;
export type LabelValue = (typeof LABELS)[SoftwareKey]["value"];

/**
 * Names software reports in `_health` (after normalisation), mapped to a
 * vocabulary key. Anything not listed maps to `other`.
 */
const NAME_ALIASES: Record<string, SoftwareKey> = {
	tranquil: "tranquil",
	knot: "knot",
	cirrus: "cirrus",
	cocoon: "cocoon",
	rsky: "rsky",
	vlpds: "vlpds",
	custos: "custos",
	"clojure-pds": "clojure",
	pegasus: "pegasus",
	millipds: "millipds",
	streamplace: "streamplace",
	tidepool: "tidepool",
	"concrnt-atproto-bridge": "concrnt",
	"socialweb-pds": "socialweb",
};

export function labelForName(name: string): LabelValue {
	const key = NAME_ALIASES[name] ?? "other";
	return LABELS[key].value;
}

export const ALL_LABEL_VALUES: LabelValue[] = Object.values(LABELS).map((l) => l.value);

export function isLabelValue(value: string): value is LabelValue {
	return (ALL_LABEL_VALUES as string[]).includes(value);
}
