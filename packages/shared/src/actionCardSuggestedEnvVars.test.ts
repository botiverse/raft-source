import assert from "node:assert/strict";
import {
  isConfigDirectoryEnvVarName,
  isSecretLookingEnvVarName,
  isSecretLookingEnvVarValue,
  suggestedEnvVarsIssues,
  SUGGESTED_ENV_VARS_MAX_ENTRIES,
  SUGGESTED_ENV_VAR_VALUE_MAX_LENGTH,
} from "./actionCardSuggestedEnvVars";
import { actionCardActionCrossFieldIssue, actionCardActionSchema, ACTION_CARD_ACTION_KEYS } from "./actionCards";
import { isControlledEnvKeyOfAnyRuntime } from "./index";

const issuesFor = (envVars: Record<string, string>) => suggestedEnvVarsIssues(envVars, isControlledEnvKeyOfAnyRuntime);
const onlyIssue = (name: string, value = "x") => {
  const issues = issuesFor({ [name]: value });
  assert.equal(issues.length, 1, `${name} is refused once`);
  return issues[0]!;
};

test("plain non-secret variables are accepted", () => {
  assert.deepEqual(issuesFor({ CODEX_HOME: "/Users/x/.codex", TEAM: "growth", LOG_LEVEL: "debug", TZ: "Europe/Berlin" }), []);
});

test("names that change what code runs are refused, in any case", () => {
  for (const name of ["PATH", "path", "LD_PRELOAD", "ld_library_path", "DYLD_INSERT_LIBRARIES", "NODE_OPTIONS", "NODE_PATH", "node_path", "PYTHONPATH", "PYTHONSTARTUP", "PYTHONHOME", "PERL5LIB", "RUBYLIB", "RUBYOPT", "BASH_ENV", "ENV", "env", "SHELL", "HOME", "Home", "PAGER", "GIT_PAGER", "MANPAGER", "EDITOR", "visual", "GIT_EDITOR", "OPENCODE_CONFIG_CONTENT"]) {
    const issue = onlyIssue(name);
    assert.equal(issue.path, `suggestedEnvVars.${name}`);
    assert.match(issue.message, /changes which programs run.*the person sets it themselves in the Create agent dialog/);
  }
});

test("proxy and endpoint names are refused, by name and by suffix, in any case", () => {
  for (const name of ["HTTP_PROXY", "https_proxy", "ALL_PROXY", "no_proxy", "OPENAI_BASE_URL", "my_base_url", "AZURE_API_BASE", "SERVICE_ENDPOINT", "GITLAB_API_URL", "REDIS_HOST", "db_host", "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_S3", "aws_endpoint_url_sts", "WEBHOOK_URL", "OIDC_REDIRECT_URI", "URL", "HOST"]) {
    assert.match(onlyIssue(name).message, /decides where the agent's traffic and credentials go/, name);
  }
});

test("TLS trust names are refused, in any case", () => {
  for (const name of ["NODE_TLS_REJECT_UNAUTHORIZED", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "ssl_cert_dir", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"]) {
    assert.match(onlyIssue(name).message, /decides which servers the agent trusts with its credentials.*the person sets it themselves/, name);
  }
});

test("runtime config directories may be proposed; the dialog leaves them unticked", () => {
  assert.deepEqual(issuesFor({ CODEX_HOME: "/c", CLAUDE_CONFIG_DIR: "/d", PI_CODING_AGENT_DIR: "/e", XDG_CONFIG_HOME: "/f" }), []);
  for (const name of ["CODEX_HOME", "codex_home", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR", "XDG_CONFIG_HOME"]) {
    assert.equal(isConfigDirectoryEnvVarName(name), true, name);
  }
  assert.equal(isConfigDirectoryEnvVarName("TEAM"), false);
});

test("secret-looking names are refused and point to the dialog's private entry", () => {
  for (const name of ["API_KEY", "OPENAI_API_KEY", "GITHUB_TOKEN", "github_token", "CLIENT_SECRET", "DB_PASSWORD", "MYSQL_PASSWD", "AWS_CREDENTIALS", "AUTH_HEADER", "OAUTH", "SESSION_ID", "COOKIE_JAR", "APIKEY", "ACCESS_KEYS"]) {
    const issue = onlyIssue(name);
    assert.equal(issue.path, `suggestedEnvVars.${name}`);
    assert.equal(issue.message, "looks like a secret; card contents are visible to everyone in the conversation. Leave it out; the person enters secret values privately in the Create agent dialog");
  }
  assert.equal(isSecretLookingEnvVarName("KEYBOARD_LAYOUT"), false, "KEY must be a whole segment or the end");
  assert.equal(isSecretLookingEnvVarName("AUTHOR_NAME"), false);
});

test("names a runtime's settings control are refused", () => {
  assert.match(onlyIssue("ANTHROPIC_CUSTOM_MODEL_OPTION").message, /set by Raft from the runtime's own settings/);
});

test("credential-looking values are refused without echoing them", () => {
  for (const value of ["sk-proj-abc", "sk_live_123", "ghp_abcdef", "xoxb-1-2", "AKIAIOSFODNN7EXAMPLE", "a8F3kQ9zL2mN7pR4sT6vW1xY5bC0dE3g"]) {
    const issue = onlyIssue("TEAM", value);
    assert.equal(issue.path, "suggestedEnvVars.TEAM");
    assert.match(issue.message, /value looks like a credential/);
    assert.equal(issue.message.includes(value), false);
  }
  assert.equal(isSecretLookingEnvVarValue("/Users/alice/projects/some-really-long-directory-name-2026"), false, "a path passes");
  assert.equal(isSecretLookingEnvVarValue("a sentence that is long enough to be over thirty two chars 1"), false, "spaces pass");
  assert.equal(isSecretLookingEnvVarValue("x".repeat(40)), false, "no digit: not a token");
});

test("limits: names, count, value length, null bytes", () => {
  const badName = issuesFor({ "1BAD": "x", "has-dash": "y" });
  assert.equal(badName.length, 2);
  assert.equal(badName[0]!.path, "suggestedEnvVars");
  assert.match(badName[0]!.message, /"1BAD" is not an environment variable name/);

  const many = Object.fromEntries(Array.from({ length: SUGGESTED_ENV_VARS_MAX_ENTRIES + 1 }, (_, i) => [`VAR_${i}`, "v"]));
  assert.match(issuesFor(many)[0]!.message, /has 33 variables; a card proposes at most 32/);
  assert.deepEqual(issuesFor(Object.fromEntries(Object.entries(many).slice(0, SUGGESTED_ENV_VARS_MAX_ENTRIES))), []);

  assert.match(onlyIssue("NOTES", "a b ".repeat(SUGGESTED_ENV_VAR_VALUE_MAX_LENGTH)).message, /at most 2000/);
  assert.deepEqual(issuesFor({ NOTES: "a ".repeat(SUGGESTED_ENV_VAR_VALUE_MAX_LENGTH / 2) }), []);
  assert.match(onlyIssue("NOTES", "a\0b").message, /null byte/);
});

test("agent:create keeps suggestedEnvVars; not with a cloud agent; dropped from the App's V2", () => {
  const parsed = actionCardActionSchema.parse({ type: "agent:create", name: "scout", suggestedEnvVars: { CODEX_HOME: "/c" } });
  assert.deepEqual(parsed.type === "agent:create" && parsed.suggestedEnvVars, { CODEX_HOME: "/c" });
  assert.equal(actionCardActionSchema.safeParse({ type: "agent:create", name: "scout", suggestedEnvVars: { A: 1 } }).success, false);
  assert.equal(actionCardActionCrossFieldIssue(parsed), null);
  const hosted = actionCardActionSchema.parse({ type: "agent:create", name: "scout", hosting: "antiproton", suggestedEnvVars: { CODEX_HOME: "/c" } });
  assert.equal(actionCardActionCrossFieldIssue(hosted)?.path, "suggestedEnvVars");
  assert.match(actionCardActionCrossFieldIssue(hosted)?.message ?? "", /cloud agent, which takes no environment variables; leave out suggestedEnvVars/);
  assert.equal(ACTION_CARD_ACTION_KEYS.suggestedEnvVars, "v2-drops");
});
