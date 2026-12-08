// Stand-in for Node built-ins and server-only packages in the browser bundle.
// Any use throws a clear error; the tools that need them are not offered.
function unavailable(name) {
	return function () {
		throw new Error(`"${String(name)}" is not available inside the Figma plugin`);
	};
}
const target = function () {};
module.exports = new Proxy(target, {
	get(_t, prop) {
		if (prop === "__esModule") return false;
		if (prop === "default") return module.exports;
		if (prop === "promises") return module.exports;
		if (prop === "sep") return "/";
		if (prop === "env") return {};
		if (prop === Symbol.toPrimitive || prop === "then") return undefined;
		return unavailable(prop);
	},
	apply(_t, _this, a) {
		throw new Error("Node built-in is not available inside the Figma plugin");
	},
	construct() {
		throw new Error("Node built-in is not available inside the Figma plugin");
	},
});
