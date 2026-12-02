/**
 * Rendered previews of HTML artifacts (docs/DESIGN.md "Artifacts"): a PNG of the top of the page
 * next to the version file (`v2.preview.png`), which the Helm app shows on the artifact's cards.
 *
 * helmd renders one when a version is published, and lazily for older versions the first time
 * `artifact.list` or `artifact.get` returns them. On macOS the renderer is Quick Look
 * (`qlmanage -t`, WebKit): it loads the stored page from disk, runs no JavaScript and the page
 * carries helmd's no-network CSP, so rendering never reaches the network. A failure leaves
 * `v2.preview.failed` so it is not tried again. Elsewhere there is no renderer and cards show no
 * preview.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { writeFileAtomic } from "../../store/fs.ts";

/** Renders the page at `htmlPath` to a PNG at `pngPath`; rejects when it cannot. */
export type HtmlPreviewRenderer = (htmlPath: string, pngPath: string) => Promise<void>;

const QLMANAGE = "/usr/bin/qlmanage";
/** Quick Look lays a page out 800 CSS px wide and square; 1600 px draws it at 2x. */
const PREVIEW_PX = 1600;
const TIMEOUT_MS = 20_000;

/** Quick Look's thumbnail of the page, or null where there is no Quick Look. */
export function defaultHtmlPreviewRenderer(): HtmlPreviewRenderer | null {
	if (process.platform !== "darwin" || !existsSync(QLMANAGE)) return null;
	return qlmanageRenderer;
}

export const qlmanageRenderer: HtmlPreviewRenderer = async (htmlPath, pngPath) => {
	const out = mkdtempSync(join(tmpdir(), "helm-preview-"));
	try {
		await new Promise<void>((resolve, reject) => {
			execFile(QLMANAGE, ["-t", "-s", String(PREVIEW_PX), "-o", out, htmlPath], { timeout: TIMEOUT_MS }, (error) =>
				error ? reject(error) : resolve(),
			);
		});
		const made = join(out, `${basename(htmlPath)}.png`);
		if (!existsSync(made)) throw new Error("Quick Look produced no thumbnail");
		writeFileAtomic(pngPath, readFileSync(made));
	} finally {
		rmSync(out, { recursive: true, force: true });
	}
};

export interface PreviewJob {
	htmlPath: string;
	pngPath: string;
	failedPath: string;
	/** Called once with the outcome (not after `dispose`). */
	done: (ok: boolean) => void;
}

/** One render at a time; a page already queued or rendering is not queued again. */
export class HtmlPreviews {
	private readonly render: HtmlPreviewRenderer;
	private readonly queue: PreviewJob[] = [];
	private readonly pending = new Set<string>();
	private running = false;
	private disposed = false;

	constructor(render: HtmlPreviewRenderer) {
		this.render = render;
	}

	/** Queue a render unless the preview exists, failed before, or is queued already. */
	request(job: PreviewJob): void {
		if (this.disposed || this.pending.has(job.pngPath)) return;
		if (existsSync(job.pngPath) || existsSync(job.failedPath)) return;
		this.pending.add(job.pngPath);
		this.queue.push(job);
		void this.next();
	}

	/** Resolves when nothing is queued or rendering (tests). */
	async idle(): Promise<void> {
		while (this.running || this.queue.length > 0) await new Promise((r) => setTimeout(r, 10));
	}

	dispose(): void {
		this.disposed = true;
		this.queue.length = 0;
	}

	private async next(): Promise<void> {
		if (this.running) return;
		this.running = true;
		try {
			for (let job = this.queue.shift(); job && !this.disposed; job = this.queue.shift()) {
				let ok = true;
				try {
					await this.render(job.htmlPath, job.pngPath);
				} catch {
					ok = false;
					try {
						writeFileAtomic(job.failedPath, "");
					} catch {
						// The artifact's folder is gone (a test's home, say): nothing to record.
					}
				}
				this.pending.delete(job.pngPath);
				if (!this.disposed) job.done(ok);
			}
		} finally {
			this.running = false;
		}
	}
}
