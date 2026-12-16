/**
 * The command that installs a runtime's own CLI on macOS or Linux, by Raft
 * runtime id: the one table the web (Add Computer's runtime list, a runtime
 * card whose web sign-in needs the CLI, #triage:#253) and the daemon (the
 * missing-CLI start failure, spawnFailureClassification.ts) both read
 * (#proj-runtime:#119). A runtime without one gets no command.
 *
 * Kimi Code's line is the one Moonshot documents (OAR's runtimes/kimi/install.js):
 * the agent runs the SDK built into Raft, but `kimi login` needs this CLI.
 * DeepSeek Harness and Bottega: OAR's documented method (runtimes/dsh/install.js,
 * runtimes/bottega/install.js), their npm packages. Cursor: its documented
 * installer for `cursor-agent`.
 */
export const RUNTIME_INSTALL_COMMANDS: Readonly<Record<string, string>> = {
  claude: "npm install -g @anthropic-ai/claude-code",
  codex: "npm install -g @openai/codex",
  pi: "npm install -g @earendil-works/pi-coding-agent",
  "kimi-sdk": "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
  dsh: "npm install -g @deepseek-ai/dsh",
  bottega: "npm install -g @botiverse/bottega",
  muse: "curl -fsSL https://dev.meta.ai/install.sh | bash",
  devin: "curl -fsSL https://cli.devin.ai/install.sh | bash",
  "minimax-code": "npm install -g @minimax-ai/code",
  cursor: "curl https://cursor.com/install -fsS | bash",
};
