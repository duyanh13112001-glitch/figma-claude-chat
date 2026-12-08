// `process` for code written for Node; the plugin has no environment.
export const process = {
	env: {},
	argv: [],
	platform: "browser",
	version: "v20.0.0",
	versions: {},
	cwd: () => "/",
	nextTick: (fn, ...a) => Promise.resolve().then(() => fn(...a)),
	on() {},
	once() {},
	off() {},
	emitWarning() {},
	exit() {},
	stdout: { write() {} },
	stderr: { write() {} },
	hrtime: Object.assign(() => [0, 0], { bigint: () => 0n }),
	memoryUsage: () => ({}),
};
