// ---------------------------------------------------------------------------
// Delegated subagent run (cline -y) with VCR playback.
//
// The cassette replays a full delegation conversation:
//   Turn 1: lead agent calls use_subagents with three prompts
//   Turns 2-4: three subagents each answer with a joke
//   Turn 5: lead agent summarizes via attempt_completion
//
// This exercises the real delegation path end to end (spawn_agent control,
// subagent event stream, result aggregation) without a live provider.
// ---------------------------------------------------------------------------

import { test } from "@microsoft/tui-test";
import {
	CLINE_BIN,
	EXIT_CODE_SUCCESS,
	TERMINAL_WIDE,
} from "../helpers/constants.js";
import { clineEnv } from "../helpers/env.js";
import { expectExitCode, expectVisible } from "../helpers/terminal.js";

test.describe("cline -y delegation via use_subagents (VCR playback)", () => {
	test.use({
		program: {
			file: CLINE_BIN,
			args: ["-y", "use subagents to tell me 3 jokes"],
		},
		...TERMINAL_WIDE,
		env: clineEnv("default", {
			CLINE_VCR_CASSETTE: "./fixtures/subagents.json",
		}),
	});

	test("completes the delegation and prints the aggregated result", async ({
		terminal,
	}) => {
		// The lead agent's attempt_completion mentions the 3 subagents and
		// repeats the joke the subagents produced.
		await expectVisible(terminal, /3 subagents|scientists trust atoms/i);
		await expectExitCode(terminal, EXIT_CODE_SUCCESS);
	});
});
