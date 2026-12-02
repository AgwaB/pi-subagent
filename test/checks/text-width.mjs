#!/usr/bin/env node
// Pi throws when a rendered line is wider than the terminal by pi-tui's
// `visibleWidth`. Our width must never be narrower than that for any code
// point, VS16 pair, or mixed string, or a task line with ✅ crashes the host.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { createJiti } from "jiti";
import { visibleWidth } from "@earendil-works/pi-tui";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { charWidth, clip, visibleLength } = await jiti.import(resolve("src/core/text-width.ts"));

const narrower = [];
for (let cp = 0x20; cp <= 0x10ffff; cp += 1) {
	if (cp >= 0xd800 && cp <= 0xdfff) continue;
	const text = String.fromCodePoint(cp);
	if (visibleWidth(text) > charWidth(cp)) narrower.push(cp.toString(16));
	if (cp < 0x30000 && visibleWidth(`${text}\ufe0f`) > visibleLength(`${text}\ufe0f`))
		narrower.push(`${cp.toString(16)}+fe0f`);
}
assert.deepEqual(narrower.slice(0, 20), [], `narrower than pi-tui: ${narrower.length} code points`);

for (const [text, columns] of [
	["✅ done", 7],
	["⚠️ warning", 10],
	["❤️", 2],
	["1️⃣", 2],
	["☕⭐🀄", 6],
	["한글", 4],
]) {
	assert.equal(visibleLength(text), columns, text);
}

// Mixed strings (seeded): joiners, skin tones, flags, keycaps, combining marks.
const pool = ["a", " ", "1", "é", "\u0301", "\u20e3", "\ufe0f", "\ufe0e", "\u200d", "\u200b", "🇰", "🇷", "👨", "👩", "🏽", "✅", "❤", "⚠", "©", "▶", "ก", "\u0e49", "\u0e33", "क", "\u094d", "\u093f", "한", "\u1161", "ᄀ", "中", "ｱ", "ﾞ", "🏴", "\u{e0067}", "\u{e007f}", "😀", "\u00ad", "\ufeff", "ء", "\u0651", "─", "…", "🀄", "\u3099", "\u{1f1e6}", "\t"];
let seed = 7;
const random = (limit) => {
	seed = (seed * 1103515245 + 12345) % 2147483648;
	return seed % limit;
};
let checked = 0;
for (let index = 0; index < 20_000; index += 1) {
	let text = "";
	for (let length = 1 + random(14); length > 0; length -= 1) text += pool[random(pool.length)];
	text = text.replace(/\t/g, "  ");
	assert.ok(visibleWidth(text) <= visibleLength(text), `narrower: ${JSON.stringify(text)}`);
	const width = 1 + random(12);
	assert.ok(visibleWidth(clip(text, width)) <= width, `clip overflow: ${JSON.stringify(text)} @${width}`);
	checked += 1;
}

console.log(JSON.stringify({ name: "check-text-width", status: "completed", codePoints: "0x20-0x10ffff", mixedStrings: checked }, null, 2));
