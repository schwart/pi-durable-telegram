/**
 * The lane of a machine input is a pure function of its source, its class and the allow table (ARCH-MSG-1203 §3.3,
 * `tla/Route.tla`). Protected classes never go to the staff lane whatever the table says; a pair that is not in the
 * source registry goes to pi. A source that can produce protected content is registered for protected classes only.
 */
export type Lane = "pi" | "sh";

/** Engine-internal wire ids, kept for records already stored by earlier releases. */
export const ESCALATION_SOURCE = "shtab";
export const STUCK_CLASS = "infra.shtab_stuck";

export const PROTECTED: ReadonlySet<string> = new Set([
	"owner",
	"owner.waiting",
	"client",
	"money",
	"form",
	"escalation",
	// The stuck-lane notice is about the staff lane itself: it never queues behind the stuck run.
	STUCK_CLASS,
]);

/**
 * Source → the classes it may claim. The engine registers only its own sources; an installation adds its producers in
 * `lanes.json: sources` (`{ "<source>": ["<class>", ...] }`), read with the allow table. A source that is in neither
 * goes to pi.
 */
export const REGISTRY: Readonly<Record<string, readonly string[]>> = {
	[ESCALATION_SOURCE]: ["escalation"],
	lanes: [STUCK_CLASS],
};

/** The engine's sources plus the installation's `sources`; the engine's own entries cannot be replaced. */
export function mergeRegistry(
	sources: Readonly<Record<string, readonly string[]>> | undefined,
): Readonly<Record<string, readonly string[]>> {
	return sources === undefined ? REGISTRY : { ...sources, ...REGISTRY };
}

/** The first allow table of step 0 (REPORT.md §3.3, §6): `infra.*` first, then the factory wake. */
export const FIRST_ALLOW: readonly string[] = ["infra.*"];
export const SECOND_ALLOW: readonly string[] = ["infra.*", "factory.wake_pi"];

/** Whether `cls` matches a table entry: exact, or `infra.*` for every `infra.` class. */
function allowed(cls: string, allow: ReadonlySet<string>): boolean {
	if (allow.has(cls)) return true;
	const dot = cls.indexOf(".");
	return dot > 0 && allow.has(`${cls.slice(0, dot)}.*`);
}

const FACTORY_CLASS_RE = /^factory\.[A-Za-z0-9_.-]+$/;

export function isFactoryClass(cls: string): boolean {
	return typeof cls === "string" && FACTORY_CLASS_RE.test(cls);
}

export function registered(
	src: string,
	cls: string,
	registry: Readonly<Record<string, readonly string[]>> = REGISTRY,
): boolean {
	if (src === "book" && isFactoryClass(cls)) return true;
	return registry[src]?.includes(cls) === true;
}

/** Receiver-side lane of book `factory.*` classes (`lanes.json: factory_routes`). */
export type FactoryRoutes = { readonly default: Lane; readonly classes: Readonly<Record<string, Lane>> };

export type RouteConfig = {
	readonly allow?: ReadonlySet<string>;
	readonly factoryRoutes?: FactoryRoutes | undefined;
	/** The installation's sources (`lanes.json: sources`), merged with the engine's. */
	readonly sources?: Readonly<Record<string, readonly string[]>> | undefined;
};

/**
 * R288 P1 (T2405): single receiver-side route setting (`lanes.json: factory_routes`) for book `factory.*` classes.
 * Protected classes always stay in `pi` regardless of config. Backward-compatible with legacy Set `allow`.
 */
// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: ported as it runs on the live install; kept flat to stay comparable
export function route(src: string, cls: string, allowOrConfig: ReadonlySet<string> | RouteConfig): Lane {
	if (PROTECTED.has(cls)) return "pi";
	const isConfig = allowOrConfig !== null && typeof allowOrConfig === "object" && !(allowOrConfig instanceof Set);
	const registry = mergeRegistry(isConfig ? (allowOrConfig as RouteConfig).sources : undefined);
	if (!registered(src, cls, registry)) return "pi";
	const allow = isConfig
		? ((allowOrConfig as RouteConfig).allow ?? new Set<string>())
		: (allowOrConfig as ReadonlySet<string>);
	const factoryRoutes = isConfig ? (allowOrConfig as RouteConfig).factoryRoutes : undefined;
	if (src === "book" && isFactoryClass(cls) && factoryRoutes) {
		const explicit = factoryRoutes.classes?.[cls];
		if (explicit === "pi" || explicit === "sh") return explicit;
		return factoryRoutes.default === "pi" ? "pi" : "sh";
	}
	return allowed(cls, allow) ? "sh" : "pi";
}

/** Sources that produce protected content are registered for protected classes only (checked by a test). */
export function registryProblems(registry: Readonly<Record<string, readonly string[]>> = REGISTRY): string[] {
	const problems: string[] = [];
	for (const [src, classes] of Object.entries(registry)) {
		const protectedOnes = classes.filter((cls) => PROTECTED.has(cls));
		if (protectedOnes.length > 0 && protectedOnes.length !== classes.length)
			problems.push(`${src}: protected and open classes mixed`);
	}
	return problems;
}
