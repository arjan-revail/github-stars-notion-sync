/**
 * Shared helpers for the local CLI scripts: ANSI colors, log lines, prompts,
 * `.env` file IO, Notion client construction.
 *
 * Why this exists: setup, backfill, and dedup all need the same handful of
 * primitives. Keeping one home for them lets us evolve the UX consistently
 * (e.g., swap colors, change the .env line format) without hunting through
 * each script.
 */

import { Client } from "@notionhq/client";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as readline from "node:readline/promises";

import { NOTION_VERSION } from "../src/repos-schema.js";

// ---------- ANSI colors + log lines ---------------------------------------

export const C = {
	dim:    (s: string) => `\x1b[2m${s}\x1b[0m`,
	bold:   (s: string) => `\x1b[1m${s}\x1b[0m`,
	red:    (s: string) => `\x1b[31m${s}\x1b[0m`,
	green:  (s: string) => `\x1b[32m${s}\x1b[0m`,
};

export function step(s: string)        { console.log(`\n${C.bold("▸")} ${C.bold(s)}`); }
export function info(s: string)        { console.log(`  ${s}`); }
export function ok(s: string)          { console.log(`  ${C.green("✓")} ${s}`); }
export function fail(s: string)        { console.log(`  ${C.red("✗")} ${s}`); }
export function bail(s: string): never { console.error(`\n${C.red("✗")} ${s}`); process.exit(1); }

// ---------- Prompt --------------------------------------------------------

export async function prompt(rl: readline.Interface, question: string, fallback?: string): Promise<string> {
	const suffix = fallback ? C.dim(` [${fallback}]`) : "";
	const answer = (await rl.question(`  ${question}${suffix}: `)).trim();
	return answer || fallback || "";
}

// ---------- .env IO -------------------------------------------------------

export function readDotenv(path: string): Record<string, string> {
	if (!fs.existsSync(path)) return {};
	const out: Record<string, string> = {};
	for (const line of fs.readFileSync(path, "utf8").split("\n")) {
		const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i.exec(line);
		if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, "");
	}
	return out;
}

export function writeDotenv(path: string, vars: Record<string, string>) {
	const lines = Object.entries(vars)
		.filter(([, v]) => v !== "" && v != null)
		.map(([k, v]) => `${k}=${v}`);
	fs.writeFileSync(path, lines.join("\n") + "\n");
}

// ---------- Env access ----------------------------------------------------

export function requireEnv(name: string): string {
	const v = process.env[name];
	if (!v) bail(`Missing ${name}. Run \`npm run setup\` first.`);
	return v;
}

// ---------- Notion client -------------------------------------------------

export function notionClient(token: string): Client {
	return new Client({ auth: token, notionVersion: NOTION_VERSION });
}

// ---------- Spinner -------------------------------------------------------

/**
 * Single-line braille spinner. Use during long-running work where output is
 * otherwise silent. `start(label)` begins animating; `update(label)` swaps
 * the message in place; `stop(finalMessage?)` clears the line.
 *
 * No-op on non-TTY stdout (CI, piped output) — just logs the label once.
 *
 * Caller must `stop()` before any other `console.log`/`console.error` or the
 * output will collide with the spinner's `\r` rewrites.
 */
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export class Spinner {
	private frame = 0;
	private interval: ReturnType<typeof setInterval> | null = null;
	private label = "";
	private readonly tty = !!process.stdout.isTTY;

	start(label: string): void {
		this.label = label;
		if (!this.tty) { console.log(`  ${label}…`); return; }
		this.frame = 0;
		this.render();
		this.interval = setInterval(() => {
			this.frame = (this.frame + 1) % SPINNER_FRAMES.length;
			this.render();
		}, 80);
	}

	update(label: string): void {
		this.label = label;
		if (this.tty) this.render();
	}

	stop(finalMessage?: string): void {
		if (this.interval) { clearInterval(this.interval); this.interval = null; }
		if (this.tty) process.stdout.write("\r\x1b[K");
		if (finalMessage) ok(finalMessage);
	}

	private render(): void {
		process.stdout.write(`\r  ${C.dim(SPINNER_FRAMES[this.frame])} ${this.label}`);
	}
}

// ---------- ntn shell-out -------------------------------------------------

export function hasNtn(): boolean {
	return spawnSync("ntn", ["--version"], { stdio: "ignore" }).status === 0;
}

export function ntnAuthed(): boolean {
	const r = spawnSync("ntn", ["doctor"], { encoding: "utf8" });
	const out = (r.stdout ?? "") + (r.stderr ?? "");
	return r.status === 0 && /Token valid\s+✔/.test(out);
}

export function runNtn(
	args: string[],
	{ capture = false, quiet = false }: { capture?: boolean; quiet?: boolean } = {},
): string {
	const stdio: any = quiet
		? "ignore"
		: capture ? ["inherit", "pipe", "pipe"] : "inherit";
	const r = spawnSync("ntn", args, { stdio, encoding: "utf8" });
	if (r.status !== 0) bail(`\`ntn ${args.join(" ")}\` failed (exit ${r.status}). See output above.`);
	return capture ? (r.stdout ?? "") : "";
}

/** Best-effort check: does the worker referenced by `workers.json` still exist? */
export function workerExists(): boolean {
	const r = spawnSync("ntn", ["workers", "get"], { stdio: "ignore" });
	return r.status === 0;
}
