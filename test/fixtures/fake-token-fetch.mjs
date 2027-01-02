// Loaded into a test's Pi with NODE_OPTIONS: every request goes to FAKE_TOKEN_SERVER, none to a real address.
// Pi puts its own fetch in place of the global one when it starts, so this one cannot be replaced. The
// test also sets a proxy that does not exist, so a request that got past this would fail, not go out.
const real = globalThis.fetch;
const server = process.env.FAKE_TOKEN_SERVER;
if (!server || !process.env.HTTPS_PROXY?.startsWith("http://127.0.0.1:")) throw new Error("not in a test");
const redirected = (input, init) => {
	const url = new URL(typeof input === "string" ? input : (input.url ?? input));
	if (url.origin === server) return real(input, init);
	return real(`${server}/${url.host}${url.pathname}`, {
		...init,
		headers: { ...init?.headers, "x-pid": String(process.pid) },
	});
};
Object.defineProperty(globalThis, "fetch", { get: () => redirected, set: () => {}, configurable: false });
