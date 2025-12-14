import type { Extension } from "@codemirror/state";
import { RangeSetBuilder, StateField, Text, Transaction } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, ViewPlugin, ViewUpdate } from "@codemirror/view";

function isWordChar(ch: string): boolean {
	// Letters/numbers across languages + underscore + apostrophe + hyphen.
	return /[\p{L}\p{N}_'-]/u.test(ch);
}

function isWhitespace(ch: string): boolean {
	return /\s/.test(ch);
}

function findFrontmatterEndPos(doc: { line(n: number): { text: string; from: number; to: number }; lines: number }): number | null {
	if (doc.lines < 1) return null;
	const firstLine = doc.line(1).text.trim();
	if (firstLine !== "---") return null;

	for (let lineNo = 2; lineNo <= doc.lines; lineNo++) {
		const t = doc.line(lineNo).text.trim();
		if (t === "---" || t === "...") {
			return doc.line(lineNo).to;
		}
	}
	return null;
}

function isHiddenTextEnabledInDoc(doc: { line(n: number): { text: string; from: number; to: number }; lines: number }): boolean {
	// Fast check: only scan the YAML frontmatter block if present.
	const endPos = findFrontmatterEndPos(doc);
	if (endPos === null) return false;

	const maxLinesToScan = Math.min(doc.lines, 200);
	for (let lineNo = 2; lineNo <= maxLinesToScan; lineNo++) {
		const raw = doc.line(lineNo).text;
		const t = raw.trim();
		// Stop at YAML terminator.
		if (t === "---" || t === "...") break;
		// Accept `hiddenText: true` (boolean, not string).
		if (/^hiddenText\s*:\s*true\s*$/i.test(t)) return true;
	}
	return false;
}

function buildHiddenWordDecorationsForAllWords(doc: Text): DecorationSet {
	const endFm = findFrontmatterEndPos(doc);
	const bodyStart = endFm === null ? 0 : Math.min(doc.length, endFm + 1);
	const startLine = doc.lineAt(bodyStart).number;

	const b = new RangeSetBuilder<Decoration>();
	for (let lineNo = startLine; lineNo <= doc.lines; lineNo++) {
		const line = doc.line(lineNo);
		const text = line.text;
		let i = 0;
		while (i < text.length) {
			while (i < text.length && !isWordChar(text[i])) i++;
			const start = i;
			while (i < text.length && isWordChar(text[i])) i++;
			const end = i;
			if (start < end) {
				b.add(line.from + start, line.from + end, hiddenWordMarkStatic);
			}
		}
	}
	return b.finish();
}

function isPosInFrontmatter(doc: Text, pos: number): boolean {
	const endPos = findFrontmatterEndPos(doc);
	return endPos !== null && pos <= endPos;
}

function findPreviousWordRange(doc: Text, spacePos: number): { from: number; to: number } | null {
	// `spacePos` is the position of the inserted space in the *current* doc.
	let i = spacePos - 1;
	if (i < 0) return null;

	// Skip punctuation immediately before space, but don't cross whitespace.
	for (;;) {
		if (i < 0) return null;
		const ch = doc.sliceString(i, i + 1);
		if (isWordChar(ch)) break;
		if (isWhitespace(ch)) return null;
		i--;
	}

	const to = i + 1;
	let j = i;
	while (j >= 0) {
		const ch = doc.sliceString(j, j + 1);
		if (!isWordChar(ch)) break;
		j--;
	}
	const from = j + 1;
	if (from >= to) return null;
	return { from, to };
}

const hiddenWordMarkAnimated = Decoration.mark({
	class: "hb-hidden-word hb-animate",
});

const hiddenWordMarkStatic = Decoration.mark({
	class: "hb-hidden-word",
});

const hiddenWordsField = StateField.define<DecorationSet>({
	create(state) {
		// When a note is already enabled, immediately hide all existing words.
		// (This keeps behavior consistent when toggling `hiddenText` on an existing file.)
		if (isHiddenTextEnabledInDoc(state.doc)) {
			return buildHiddenWordDecorationsForAllWords(state.doc);
		}
		return Decoration.none;
	},
	update(decos, tr) {
		decos = decos.map(tr.changes);

		if (!tr.docChanged) return decos;

		const doc = tr.newDoc;
		const wasEnabled = isHiddenTextEnabledInDoc(tr.startState.doc);
		const isEnabled = isHiddenTextEnabledInDoc(doc);

		// Handle toggling on/off inside the document (Properties / YAML edits).
		if (wasEnabled !== isEnabled) {
			return isEnabled ? buildHiddenWordDecorationsForAllWords(doc) : Decoration.none;
		}

		if (!isEnabled) return Decoration.none;

		// Only respond to user-initiated edit-like transactions (typing, delete/backspace).
		const userEvent = tr.annotation(Transaction.userEvent);
		if (userEvent && !(userEvent.startsWith("input") || userEvent.startsWith("delete"))) {
			return decos;
		}

		// If the user edits inside a hidden word (backspace, overwrite, etc),
		// remove the affected hidden marks so re-typing + space can hide again.
		{
			type Touch = { from: number; to: number; isDeletion: boolean };
			const touches: Touch[] = [];

			tr.changes.iterChanges((fromA, toA, fromB, _toB, inserted) => {
				const insLen = inserted.length;
				const isDeletion = toA > fromA && insLen === 0;
				const toB = fromB + insLen;

				touches.push({ from: fromB, to: toB, isDeletion });
			});

			if (touches.length > 0 && decos.size > 0) {
				decos = decos.update({
					filter: (from, to) => {
						for (const t of touches) {
							if (t.isDeletion) {
								// A deletion maps to a point in the new doc.
								// Use inclusive bounds so backspace at edges still clears the mark.
								if (t.from >= from && t.from <= to) return false;
							} else {
								// Insert/replace touches a range in the new doc.
								// Use inclusive bounds so inserting at the end of a hidden word clears it
								// (otherwise rehiding after edits can be blocked by overlap).
								if (t.from <= to && t.to >= from) return false;
							}
						}
						return true;
					},
				});
			}
		}

		const rangesToAdd: Array<{ from: number; to: number }> = [];

		tr.changes.iterChanges((_fromA, _toA, fromB, _toB, inserted) => {
			const text = inserted.toString();
			if (!text.includes(" ")) return;

			for (let idx = 0; idx < text.length; idx++) {
				if (text[idx] !== " ") continue;
				const spacePos = fromB + idx;
				if (isPosInFrontmatter(doc, spacePos)) continue;

				const wordRange = findPreviousWordRange(doc, spacePos);
				if (!wordRange) continue;

				rangesToAdd.push(wordRange);
			}
		});

		if (rangesToAdd.length === 0) return decos;

		// Avoid nested/duplicate marks by rebuilding with the new marks applied once per range.
		const b = new RangeSetBuilder<Decoration>();
		decos.between(0, doc.length, (from: number, to: number, value: Decoration) => {
			b.add(from, to, value);
		});
		for (const r of rangesToAdd) {
			let overlaps = false;
			decos.between(r.from, r.to, () => {
				overlaps = true;
			});
			if (!overlaps) {
				b.add(r.from, r.to, hiddenWordMarkAnimated);
			}
		}
		return b.finish();
	},
	provide: (f) => EditorView.decorations.from(f),
});

const revealMark = Decoration.mark({
	class: "hb-reveal",
});

function computeRevealDecorations(view: EditorView): DecorationSet {
	const hidden = view.state.field(hiddenWordsField, false);
	if (!hidden || view.state.selection.ranges.every((r) => r.empty)) return Decoration.none;

	const b = new RangeSetBuilder<Decoration>();
	for (const sel of view.state.selection.ranges) {
		if (sel.empty) continue;
		const from = Math.min(sel.from, sel.to);
		const to = Math.max(sel.from, sel.to);
		hidden.between(from, to, (dFrom: number, dTo: number) => {
			const rFrom = Math.max(from, dFrom);
			const rTo = Math.min(to, dTo);
			if (rFrom < rTo) b.add(rFrom, rTo, revealMark);
		});
	}
	return b.finish();
}

const revealOnSelectionPlugin = ViewPlugin.fromClass(
	class {
		decorations: DecorationSet;
		constructor(view: EditorView) {
			this.decorations = computeRevealDecorations(view);
		}
		update(update: ViewUpdate) {
			if (update.selectionSet || update.docChanged) {
				this.decorations = computeRevealDecorations(update.view);
			}
		}
	},
	{
		decorations: (v) => v.decorations,
	},
);

export function createHideBehindExtension(): Extension {
	return [hiddenWordsField, revealOnSelectionPlugin];
}


