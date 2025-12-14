import { Plugin } from "obsidian";
import { createHideBehindExtension } from "./src/hideBehindExtension";

export default class HideBehindPlugin extends Plugin {
	async onload() {
		// Always register the CM6 extension; it self-gates per note by reading YAML `hiddenText: true`.
		this.registerEditorExtension(createHideBehindExtension());
	}
}
