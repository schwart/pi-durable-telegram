/** Producers of the lane tests and the classes each may claim (`lanes.json: sources`). */
export const TEST_SOURCES: Readonly<Record<string, readonly string[]>> = {
	book: ["factory.wake_pi", "factory.trouble", "factory.confirm", "factory.summary", "factory.question"],
	"host-watch": ["infra.host_down", "infra.host_back", "infra.disk", "infra.load", "infra.duty"],
	"host-watch.owner": ["owner.waiting"],
	"client-watch": ["client"],
	"money-watch": ["money"],
	"pi-factory-ack": ["infra.factory_ack"],
};
