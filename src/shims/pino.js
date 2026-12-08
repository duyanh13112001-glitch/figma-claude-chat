// Minimal pino stand-in: routes to the browser console (debug/info stay quiet).
function make(bindings) {
	const tag = bindings && bindings.component ? `[${bindings.component}]` : "[tools]";
	const log = (fn) => (obj, msg) => {
		if (typeof obj === "string") return fn(tag, obj);
		return fn(tag, msg || "", obj);
	};
	const logger = {
		level: "warn",
		trace() {},
		debug() {},
		info() {},
		warn: log(console.warn.bind(console)),
		error: log(console.error.bind(console)),
		fatal: log(console.error.bind(console)),
		child: (b) => make({ ...bindings, ...b }),
		isLevelEnabled: () => false,
	};
	return logger;
}
function pino() {
	return make({});
}
pino.destination = () => ({});
pino.transport = () => ({});
pino.stdTimeFunctions = { isoTime: () => "" };
module.exports = pino;
module.exports.default = pino;
