// Which below-editor widget line is selected, shared by cooperating Pi extensions loaded in the
// same process (pi-subagent and agent-workflow). With an empty editor ↓ selects the first line,
// ↓/↑ move between lines in rank order and back to the editor, Enter opens the selected widget.
// Each extension keeps its own copy of this file; the global record is the only contract.

const RING = Symbol.for("pi.belowEditorFocus.v1");

export interface FocusMember {
	/** Screen order: lower ranks sit higher (pi-subagent 100, agent-workflow 200). */
	rank: number;
	requestRender(): void;
}

interface FocusRing {
	version: 1;
	/** The selected widget key; undefined while the editor has focus. */
	focused: string | undefined;
	members: Map<string, FocusMember>;
}

function ring(): FocusRing {
	// SAFETY: globalThis is an ordinary object; only this symbol-keyed slot is read or written,
	// and its shape is checked (version, members) before use.
	const scope = globalThis as unknown as Record<symbol, unknown>;
	const existing = scope[RING] as FocusRing | undefined;
	if (existing?.version === 1 && existing.members instanceof Map)
		return existing;
	const created: FocusRing = {
		version: 1,
		focused: undefined,
		members: new Map(),
	};
	scope[RING] = created;
	return created;
}

function ordered(): string[] {
	return [...ring().members.entries()]
		.sort(
			([leftKey, left], [rightKey, right]) =>
				left.rank - right.rank || leftKey.localeCompare(rightKey),
		)
		.map(([key]) => key);
}

function renderAll(): void {
	for (const member of ring().members.values()) member.requestRender();
}

/** A widget shows a line: it takes part in ↑↓ selection. */
export function joinFocus(key: string, member: FocusMember): void {
	ring().members.set(key, member);
}

/** The widget shows nothing (or is gone): it leaves selection, and the editor gets focus back. */
export function leaveFocus(key: string): void {
	const shared = ring();
	if (!shared.members.delete(key)) return;
	if (shared.focused === key) {
		shared.focused = undefined;
		renderAll();
	}
}

/** The selected key, when it belongs to a widget that is still shown. */
export function focusedKey(): string | undefined {
	const shared = ring();
	return shared.focused !== undefined && shared.members.has(shared.focused)
		? shared.focused
		: undefined;
}

/** The first line ↓ selects from the editor (it shows the hint). */
export function firstFocusKey(): string | undefined {
	return ordered()[0];
}

/** Select a line (or the editor with undefined) and redraw every member. */
export function setFocus(key: string | undefined): void {
	ring().focused = key;
	renderAll();
}

/** Move the selection one line: ↓ stops at the last line, ↑ past the first returns to the editor. */
export function moveFocus(from: string, direction: "up" | "down"): void {
	const keys = ordered();
	const index = keys.indexOf(from);
	if (direction === "down")
		setFocus(keys[Math.min(keys.length - 1, Math.max(0, index + 1))] ?? from);
	else setFocus(index > 0 ? keys[index - 1] : undefined);
}
