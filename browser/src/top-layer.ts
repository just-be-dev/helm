/**
 * Keep the extension's in-page UI (the picker, the comment bubble) above everything the page shows.
 *
 * The page's modal `<dialog>`s and popovers sit in the browser's top layer, above any z-index, and
 * a modal dialog makes everything outside it inert. So the UI's host element is itself a manual
 * popover (top layer), mounted inside the topmost open modal dialog (not inert) and re-shown
 * whenever the page opens another dialog or popover, so it is always the last, topmost entry of
 * the top layer. The host covers the viewport with `pointer-events: none`; give the interactive
 * parts inside it `pointer-events: auto`.
 */

/** Mount `host` on top and keep it there; returns a function that stops watching and removes it. */
export function keepOnTop(host: HTMLElement): () => void {
	host.setAttribute("popover", "manual");
	Object.assign(host.style, {
		position: "fixed",
		inset: "0",
		width: "100vw",
		height: "100vh",
		maxWidth: "none",
		maxHeight: "none",
		margin: "0",
		padding: "0",
		border: "0",
		background: "transparent",
		overflow: "visible",
		pointerEvents: "none",
		zIndex: "2147483647",
	});
	let active = true;
	let lastModal: Element | undefined;
	const mount = () => {
		const modals = [...document.querySelectorAll("dialog")].filter((d) => d.matches(":modal"));
		const parent =
			(lastModal && modals.includes(lastModal as HTMLDialogElement) ? lastModal : modals.at(-1)) ??
			document.documentElement;
		if (host.isConnected && host.matches(":popover-open")) host.hidePopover();
		if (host.parentNode !== parent) parent.append(host);
		try {
			host.showPopover();
		} catch {
			// No Popover API (old browser): the z-index still covers ordinary pages.
		}
	};
	let remounting = false;
	const opened = (t: EventTarget | null) => {
		if (remounting || t === host) return;
		if (t instanceof HTMLDialogElement && t.matches(":modal")) lastModal = t;
		remounting = true;
		queueMicrotask(() => {
			remounting = false;
			if (active) mount();
		});
	};
	const onToggle = (e: Event) => opened(e.target);
	// Dialogs opened with showModal() fire no toggle event in older Chrome: watch `open`.
	const observer = new MutationObserver((records) => {
		if (records.some((r) => r.target !== host)) opened(records.at(-1)?.target ?? null);
	});
	observer.observe(document, { subtree: true, attributes: true, attributeFilter: ["open"] });
	document.addEventListener("toggle", onToggle, true);
	mount();
	return () => {
		active = false;
		observer.disconnect();
		document.removeEventListener("toggle", onToggle, true);
		host.remove();
	};
}
