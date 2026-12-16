/**
 * Runtime form v2 copy by request language (packages/runtime-form README,
 * "Protocol v2"). The form structure is the same in every language; only the
 * display strings in `uiSchema.localization` and the generic option labels of an
 * option source change.
 *
 * A client asks with `Accept-Language` (BCP 47) on the v2 form, edit form and
 * option-source requests; a client that sends none gets English, exactly as
 * before. Translations are keyed by the English string, so copy that has no
 * translation yet stays English instead of disappearing. Wording follows the web
 * app's messages for the same locale (packages/web/src/i18n/messages/).
 */
import type { Response } from "express";
import type { RuntimeFormV2Definition, RuntimeFormV2Option } from "@botiverse/raft-runtime-form";
import { displayLocaleTag, matchDisplayLocale } from "@botiverse/raft-shared";
import type { DisplayLocale } from "@botiverse/raft-shared";

/** Copy follows the display-locale registry: one table per non-English locale. */
export type RuntimeFormCopyLocale = DisplayLocale;

const ZH_CN: Readonly<Record<string, string>> = Object.freeze({
  // Codex access (task #113)
  "Access":
    "访问权限",
  "Changing it restarts the agent if it's running. It won't remember the conversation in progress. Its memory and files are kept.":
    "修改后，运行中的 Agent 会重启。它不会记得正在进行的对话，记忆和文件都保留。",
  "Full access (default)": "完全访问（默认）",
  "Use this Computer's Codex config":
    "使用这台电脑的 Codex 配置",
  "No limit on where Codex can write.": "不限制 Codex 可以写入的位置。",
  "Codex can write only inside this agent's workspace (and a few folders Raft needs). It can still read the rest of this computer and use the network, so this doesn't separate agents from each other. Background jobs (raft proc) don't work. A git repository at the workspace root can't commit; clone repositories into a folder inside the workspace instead.":
    "Codex 只能在这个 Agent 的工作区（以及 Raft 需要的少数文件夹）内写入。它仍能读取这台电脑上的其他内容并使用网络，所以这不会把 Agent 彼此隔开。后台任务（raft proc）无法使用。位于工作区根目录的 git 仓库无法提交；请把仓库克隆到工作区内的某个文件夹中。",
  "Codex follows the config.toml in this agent's Codex home: its own CODEX_HOME if you set one in its environment variables, otherwise ~/.codex of the Computer's owner. The agent can usually edit that file, so don't rely on it as a limit: choose Auto to have Raft keep Codex inside the workspace. If the config makes Codex ask for approval, the request is declined, unless Codex's auto-reviewer is on. Background jobs (raft proc) don't work.":
    "Codex 按这个 Agent 的 Codex 主目录里的 config.toml 运行：如果你在它的环境变量里设置了 CODEX_HOME，就用它自己的；否则用这台电脑所有者的 ~/.codex。Agent 通常可以修改这个文件，所以不要把它当作限制：如果希望 Raft 把 Codex 限制在工作区内，请选择“自动”。如果该配置让 Codex 请求审批，请求会被拒绝，除非开启了 Codex 的自动审核。后台任务（raft proc）无法使用。",
  "Models from this computer's Qwen Code settings. You can also type a model ID. Qwen Code has no login: set its provider with OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL under Environment variables.":
    "这台电脑上 Qwen Code 设置里的模型。也可以直接填写模型 ID。Qwen Code 没有登录：在环境变量里用 OPENAI_API_KEY、OPENAI_BASE_URL 和 OPENAI_MODEL 设置它的模型服务。",
  "Models available to this computer's Qoder login (qodercli login). You can also type a model ID.":
    "这台电脑上 Qoder 登录（qodercli login）可用的模型。也可以直接填写模型 ID。",
  "Models available to this computer's Muse Code login (or META_API_KEY). You can also type a model ID.":
    "这台电脑上 Muse Code 登录（或 META_API_KEY）可用的模型。也可以直接填写模型 ID。",
  "Models available to this computer's Devin login (devin auth login or WINDSURF_API_KEY). You can also type a model ID.":
    "这台电脑上 Devin 登录（devin auth login 或 WINDSURF_API_KEY）可用的模型。也可以直接填写模型 ID。",
  "The model set in MiniMax Code's own settings on this computer, or type a model ID. MiniMax Code runs with full access: it runs commands and edits files without asking, wherever this computer's account can.":
    "使用这台电脑上 MiniMax Code 自己设置里的模型，也可以直接填写模型 ID。MiniMax Code 以完全权限运行：它会直接执行命令和修改文件，不会先询问，凡是这台电脑的账户能访问的地方都可以。",
  "Models DeepSeek Harness can use on this computer, as provider/model. You can also type one. Set its DeepSeek API key in dsh's own settings on the computer, or as DEEPSEEK_API_KEY under Environment variables.":
    "这台电脑上 DeepSeek Harness 可用的模型，格式为 provider/model。也可以直接填写。DeepSeek API 密钥在这台电脑上 dsh 自己的设置里配置，或在环境变量里设置 DEEPSEEK_API_KEY。",
  "Models available to this computer's Antigravity login; the one Antigravity starts on is preselected. You can also type a model ID.":
    "这台电脑上 Antigravity 登录可用的模型，已预选 Antigravity 默认启动的那个。也可以直接填写模型 ID。",
  // Field labels
  "API key": "API 密钥",
  "Authentication": "身份验证",
  "API URL": "API URL",
  "Base URL": "Base URL",
  "Claude command": "Claude 命令",
  "Effort": "推理强度",
  "Environment variables": "环境变量",
  "Fast mode": "快速模式",
  "Speed": "速度",
  "Faster speeds use more of your plan.": "越快的档位消耗的套餐额度越多。",
  "Standard · Default speed": "标准 · 默认速度",
  "Fast tier": "快速档",
  "Load local Pi extensions": "加载本机 Pi 扩展",
  "Model": "模型",
  "Model ID": "模型 ID",
  "Provider": "提供方",
  "Reasoning": "推理强度",
  "Supports image input": "支持图片输入",
  "Thinking effort": "思考强度",
  "Tier": "档位",
  // Field hints
  "Configured uses this computer's Pi auth.json. Any other provider uses the API key you enter here.":
    "选“已配置”时，使用这台电脑上的 Pi auth.json。选其他提供方时，使用你在这里填写的 API 密钥。",
  "Default keeps Claude Code's own provider settings on this computer. Custom uses the API URL and key below for this agent.":
    "选“默认”时，使用这台电脑上 Claude Code 自己的提供方设置。选“自定义”时，这个 Agent 使用下面填写的 API URL 和密钥。",
  "Use Bearer token for a gateway that expects an Authorization header.": "网关要求 Authorization 请求头时，选择 Bearer token。",
  "Context window (tokens)": "上下文窗口（token）",
  // Bottega context size
  "Context window": "上下文窗口",
  "Default lets Bottega choose the size.": "选择“默认”则由 Bottega 决定大小。",
  "Optional. Overrides the model's context window. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "可选。覆盖这个模型的上下文窗口。留空则用列表里这个模型自带的值，或 Raft 的默认值。网关可以自动提供这两个上限。[了解更多](https://docs.raft.build/zh-cn/developers/gateway-model-limits/)",
  "Max output tokens": "单次最大输出 token",
  "Optional. Overrides the most tokens the model may write in one reply. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "可选。覆盖模型一次回复最多能写的 token 数。留空则用列表里这个模型自带的值，或 Raft 的默认值。网关可以自动提供这两个上限。[了解更多](https://docs.raft.build/zh-cn/developers/gateway-model-limits/)",
  "Turn on only if this gateway and model accept images.": "仅当这个 gateway 和模型接受图片时开启。",
  "The path or command that starts Claude Code.": "启动 Claude Code 的路径或命令。",
  "Faster replies, at a higher cost per token.": "回复更快，但每个 token 的成本更高。",
  "Load enabled Pi extensions installed on the computer running this agent. Applying changes restarts a running agent.":
    "加载运行此 Agent 的电脑上已安装并启用的 Pi 扩展。应用更改会重启正在运行的 Agent。",
  "Models Claude Code accepts. You can also type a model ID.": "Claude Code 支持的模型。也可以直接填写模型 ID。",
  "Models GitHub Copilot CLI accepts. You can also type a model ID.": "GitHub Copilot CLI 支持的模型。也可以直接填写模型 ID。",
  "Models available from this computer's Codex CLI. You can also type a model ID.":
    "这台电脑上 Codex CLI 可用的模型。也可以直接填写模型 ID。",
  "Models Cursor can use on this computer. You can also type a model ID.":
    "这台电脑上 Cursor 可用的模型。也可以直接填写模型 ID。",
  "Models available from this computer's Grok CLI.": "这台电脑上 Grok CLI 可用的模型。",
  "Models available from this computer's Kimi CLI configuration.": "这台电脑上 Kimi CLI 配置中可用的模型。",
  "Models available from this computer's Kimi configuration.": "这台电脑上 Kimi 配置中可用的模型。",
  "Models available from this computer's OpenCode configuration.": "这台电脑上 OpenCode 配置中可用的模型。",
  "Models available from this computer's Pi configuration. You can also type a model ID.":
    "这台电脑上 Pi 配置中可用的模型。也可以直接填写模型 ID。",
  "Models the selected provider offers.": "所选提供方提供的模型。",
  "Pick a model from the list. Where the provider allows it, you can also type a model ID.": "从列表里选一个模型。提供方支持时，也可以直接填写模型 ID。",
  // Choice descriptions. Effort level names stay English, as in the web app.
  // Translated, unlike the other level names: it says what the level does.
  "No reasoning": "不推理",
  "Answers directly, without a thinking phase": "直接回答，不进行思考",
  "Very light reasoning for the fastest responses": "极少量推理，响应最快",
  "Fast responses with lighter reasoning": "快速响应，推理较轻",
  "Balances speed and reasoning depth for everyday tasks": "在日常任务中平衡速度与推理深度",
  "Greater reasoning depth for complex problems": "针对复杂问题提供更深入的推理",
  "Extra high reasoning depth for complex problems": "针对复杂问题提供极高推理深度",
  "Maximum reasoning depth for the hardest problems": "针对最难的问题提供最大推理深度",
  "Maximum reasoning with automatic task delegation": "最大推理，并自动进行任务委派",
  "Keeps working on long tasks; consumes usage limits faster": "长任务持续工作，额度消耗更快",
  "Lower latency": "更低延迟",
  // Generic option labels (model and provider names are never translated)
  "Auto": "自动",
  "Configured": "已配置",
  "Configured Default": "已配置的默认值",
  "Configured Default / Auto": "已配置的默认值 / 自动",
  "API key (x-api-key)": "API 密钥（x-api-key）",
  "Bearer token (Authorization)": "Bearer token（Authorization）",
  "Custom": "自定义",
  "Default": "默认",
});

const JA: Readonly<Record<string, string>> = Object.freeze({
  // Codex access (task #113)
  "Access":
    "アクセス",
  "Changing it restarts the agent if it's running. It won't remember the conversation in progress. Its memory and files are kept.":
    "変更すると、実行中のエージェントは再起動します。進行中の会話は覚えていません。記憶とファイルは保持されます。",
  "Full access (default)": "フルアクセス（デフォルト）",
  "Use this Computer's Codex config":
    "このコンピューターの Codex 設定を使う",
  "No limit on where Codex can write.": "Codex が書き込める場所に制限はありません。",
  "Codex can write only inside this agent's workspace (and a few folders Raft needs). It can still read the rest of this computer and use the network, so this doesn't separate agents from each other. Background jobs (raft proc) don't work. A git repository at the workspace root can't commit; clone repositories into a folder inside the workspace instead.":
    "Codex が書き込めるのは、このエージェントのワークスペース（と Raft が必要とする一部のフォルダー）の中だけです。このコンピューターの他の場所は読み取れ、ネットワークも使えるため、エージェント同士は分離されません。バックグラウンドジョブ（raft proc）は使えません。ワークスペースのルートにある git リポジトリはコミットできないので、リポジトリはワークスペース内のフォルダーにクローンしてください。",
  "Codex follows the config.toml in this agent's Codex home: its own CODEX_HOME if you set one in its environment variables, otherwise ~/.codex of the Computer's owner. The agent can usually edit that file, so don't rely on it as a limit: choose Auto to have Raft keep Codex inside the workspace. If the config makes Codex ask for approval, the request is declined, unless Codex's auto-reviewer is on. Background jobs (raft proc) don't work.":
    "Codex は、このエージェントの Codex ホームにある config.toml に従います。環境変数で CODEX_HOME を設定していればそれを、そうでなければコンピューター所有者の ~/.codex を使います。通常、エージェントはこのファイルを編集できるため、制限としては当てにしないでください。Raft に Codex をワークスペース内に留めさせたい場合は「自動」を選んでください。設定によって Codex が承認を求めると、その要求は拒否されます。ただし Codex の自動レビューが有効な場合は除きます。バックグラウンドジョブ（raft proc）は使えません。",
  "Models from this computer's Qwen Code settings. You can also type a model ID. Qwen Code has no login: set its provider with OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL under Environment variables.":
    "このコンピューターの Qwen Code 設定にあるモデルです。モデル ID を直接入力することもできます。Qwen Code にはログインがありません。環境変数の OPENAI_API_KEY、OPENAI_BASE_URL、OPENAI_MODEL でプロバイダーを設定してください。",
  "Models available to this computer's Qoder login (qodercli login). You can also type a model ID.":
    "このコンピューターの Qoder ログイン（qodercli login）で使えるモデルです。モデル ID を直接入力することもできます。",
  "Models available to this computer's Muse Code login (or META_API_KEY). You can also type a model ID.":
    "このコンピューターの Muse Code ログイン（または META_API_KEY）で使えるモデルです。モデル ID を直接入力することもできます。",
  "Models available to this computer's Devin login (devin auth login or WINDSURF_API_KEY). You can also type a model ID.":
    "このコンピューターの Devin ログイン（devin auth login または WINDSURF_API_KEY）で使えるモデルです。モデル ID を直接入力することもできます。",
  "The model set in MiniMax Code's own settings on this computer, or type a model ID. MiniMax Code runs with full access: it runs commands and edits files without asking, wherever this computer's account can.":
    "このコンピューターの MiniMax Code 自身の設定にあるモデルです。モデル ID を直接入力することもできます。MiniMax Code はフルアクセスで動作します。確認せずにコマンドを実行しファイルを編集し、このコンピューターのアカウントが届く範囲すべてが対象です。",
  "Models DeepSeek Harness can use on this computer, as provider/model. You can also type one. Set its DeepSeek API key in dsh's own settings on the computer, or as DEEPSEEK_API_KEY under Environment variables.":
    "このコンピューターの DeepSeek Harness で使えるモデルです（provider/model 形式）。直接入力することもできます。DeepSeek API キーは、このコンピューター上の dsh 自身の設定で設定するか、環境変数の DEEPSEEK_API_KEY で設定してください。",
  "Models available to this computer's Antigravity login; the one Antigravity starts on is preselected. You can also type a model ID.":
    "このコンピューターの Antigravity ログインで使えるモデルです。Antigravity が起動時に使うモデルが選択済みです。モデル ID を直接入力することもできます。",
  // Field labels
  "API key": "API キー",
  "Authentication": "認証",
  "API URL": "API URL",
  "Base URL": "ベース URL",
  "Claude command": "Claude コマンド",
  "Effort": "推論の強度",
  "Environment variables": "環境変数",
  "Fast mode": "高速モード",
  "Speed": "速度",
  "Faster speeds use more of your plan.": "速いほどプランの使用量が増えます。",
  "Standard · Default speed": "標準 · デフォルトの速度",
  "Fast tier": "高速ティア",
  "Load local Pi extensions": "ローカルの Pi 拡張機能を読み込む",
  "Model": "モデル",
  "Model ID": "モデル ID",
  "Provider": "プロバイダー",
  "Reasoning": "推論の強度",
  "Supports image input": "画像入力に対応",
  "Thinking effort": "思考の強度",
  "Tier": "ティア",
  // Field hints
  "Configured uses this computer's Pi auth.json. Any other provider uses the API key you enter here.":
    "「設定済み」では、このコンピューターの Pi auth.json を使います。その他のプロバイダーでは、ここに入力した API キーを使います。",
  "Default keeps Claude Code's own provider settings on this computer. Custom uses the API URL and key below for this agent.":
    "「デフォルト」では、このコンピューターの Claude Code 自身のプロバイダー設定を使います。「カスタム」では、このエージェントは下に入力した API URL とキーを使います。",
  "Use Bearer token for a gateway that expects an Authorization header.": "Authorization ヘッダーを求めるゲートウェイでは Bearer token を選んでください。",
  "Context window (tokens)": "コンテキストウィンドウ（トークン）",
  // Bottega context size
  "Context window": "コンテキストウィンドウ",
  "Default lets Bottega choose the size.": "「デフォルト」ではサイズを Bottega に任せます。",
  "Optional. Overrides the model's context window. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "任意。このモデルのコンテキストウィンドウを上書きします。空欄なら一覧にあるモデル自身の値、または Raft の既定値を使います。ゲートウェイは両方の上限を自動で提供できます。[詳細を見る](https://docs.raft.build/developers/gateway-model-limits/)",
  "Max output tokens": "最大出力トークン",
  "Optional. Overrides the most tokens the model may write in one reply. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "任意。モデルが 1 回の返答で書けるトークンの上限を上書きします。空欄なら一覧にあるモデル自身の値、または Raft の既定値を使います。ゲートウェイは両方の上限を自動で提供できます。[詳細を見る](https://docs.raft.build/developers/gateway-model-limits/)",
  "Turn on only if this gateway and model accept images.": "このゲートウェイとモデルが画像に対応している場合のみ有効にしてください。",
  "The path or command that starts Claude Code.": "Claude Code を起動するパスまたはコマンド。",
  "Faster replies, at a higher cost per token.": "応答が速くなりますが、トークンあたりのコストは高くなります。",
  "Load enabled Pi extensions installed on the computer running this agent. Applying changes restarts a running agent.":
    "このエージェントを実行しているコンピューターにインストールされ、有効になっている Pi 拡張機能を読み込みます。変更を適用すると、実行中のエージェントは再起動されます。",
  "Models Claude Code accepts. You can also type a model ID.": "Claude Code で使えるモデルです。モデル ID を直接入力することもできます。",
  "Models GitHub Copilot CLI accepts. You can also type a model ID.": "GitHub Copilot CLI で使えるモデルです。モデル ID を直接入力することもできます。",
  "Models available from this computer's Codex CLI. You can also type a model ID.":
    "このコンピューターの Codex CLI で使えるモデルです。モデル ID を直接入力することもできます。",
  "Models Cursor can use on this computer. You can also type a model ID.":
    "このコンピューターの Cursor で使えるモデルです。モデル ID を直接入力することもできます。",
  "Models available from this computer's Grok CLI.": "このコンピューターの Grok CLI で使えるモデルです。",
  "Models available from this computer's Kimi CLI configuration.": "このコンピューターの Kimi CLI の設定で使えるモデルです。",
  "Models available from this computer's Kimi configuration.": "このコンピューターの Kimi の設定で使えるモデルです。",
  "Models available from this computer's OpenCode configuration.": "このコンピューターの OpenCode の設定で使えるモデルです。",
  "Models available from this computer's Pi configuration. You can also type a model ID.":
    "このコンピューターの Pi の設定で使えるモデルです。モデル ID を直接入力することもできます。",
  "Models the selected provider offers.": "選択したプロバイダーが提供するモデルです。",
  "Pick a model from the list. Where the provider allows it, you can also type a model ID.": "一覧からモデルを選んでください。プロバイダーが対応していれば、モデル ID を直接入力することもできます。",
  // Choice descriptions. Effort level names stay English, as in the web app.
  "No reasoning": "推論なし",
  "Answers directly, without a thinking phase": "思考せずに直接回答",
  "Very light reasoning for the fastest responses": "ごく軽い推論で最速に応答",
  "Fast responses with lighter reasoning": "軽めの推論で高速に応答",
  "Balances speed and reasoning depth for everyday tasks": "日常的なタスク向けに速度と推論の深さを両立",
  "Greater reasoning depth for complex problems": "複雑な問題に向けてより深く推論",
  "Extra high reasoning depth for complex problems": "複雑な問題に向けて非常に深く推論",
  "Maximum reasoning depth for the hardest problems": "最も難しい問題に向けて最大限の深さで推論",
  "Maximum reasoning with automatic task delegation": "最大限の推論とタスクの自動委任",
  "Keeps working on long tasks; consumes usage limits faster": "長いタスクを粘り強く続けます。利用上限を早く消費します",
  "Lower latency": "低レイテンシー",
  // Generic option labels (model and provider names are never translated)
  "Auto": "自動",
  "Configured": "設定済み",
  "Configured Default": "設定済みのデフォルト",
  "Configured Default / Auto": "設定済みのデフォルト / 自動",
  "API key (x-api-key)": "API キー（x-api-key）",
  "Bearer token (Authorization)": "Bearer token（Authorization）",
  "Custom": "カスタム",
  "Default": "デフォルト",
});

const ES: Readonly<Record<string, string>> = Object.freeze({
  // Codex access (task #113)
  "Access":
    "Acceso",
  "Changing it restarts the agent if it's running. It won't remember the conversation in progress. Its memory and files are kept.":
    "Al cambiarlo, el agente se reinicia si está en ejecución. No recordará la conversación en curso. Se conservan su memoria y sus archivos.",
  "Full access (default)": "Acceso total (predeterminado)",
  "Use this Computer's Codex config":
    "Usar la configuración de Codex de esta computadora",
  "No limit on where Codex can write.": "Codex puede escribir en cualquier lugar.",
  "Codex can write only inside this agent's workspace (and a few folders Raft needs). It can still read the rest of this computer and use the network, so this doesn't separate agents from each other. Background jobs (raft proc) don't work. A git repository at the workspace root can't commit; clone repositories into a folder inside the workspace instead.":
    "Codex solo puede escribir dentro del espacio de trabajo de este agente (y en algunas carpetas que Raft necesita). Aún puede leer el resto de esta computadora y usar la red, así que esto no separa a los agentes entre sí. Los trabajos en segundo plano (raft proc) no funcionan. Un repositorio git en la raíz del espacio de trabajo no puede hacer commits; clona los repositorios en una carpeta dentro del espacio de trabajo.",
  "Codex follows the config.toml in this agent's Codex home: its own CODEX_HOME if you set one in its environment variables, otherwise ~/.codex of the Computer's owner. The agent can usually edit that file, so don't rely on it as a limit: choose Auto to have Raft keep Codex inside the workspace. If the config makes Codex ask for approval, the request is declined, unless Codex's auto-reviewer is on. Background jobs (raft proc) don't work.":
    "Codex sigue el config.toml del directorio de Codex de este agente: su propio CODEX_HOME si lo defines en sus variables de entorno o, si no, el ~/.codex del propietario de la computadora. Normalmente el agente puede editar ese archivo, así que no lo uses como límite: elige Automático para que Raft mantenga a Codex dentro del espacio de trabajo. Si la configuración hace que Codex pida aprobación, la solicitud se rechaza, salvo que el revisor automático de Codex esté activado. Los trabajos en segundo plano (raft proc) no funcionan.",
  "Models from this computer's Qwen Code settings. You can also type a model ID. Qwen Code has no login: set its provider with OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL under Environment variables.":
    "Modelos de la configuración de Qwen Code en este equipo. También puedes escribir un ID de modelo. Qwen Code no tiene inicio de sesión: configura su proveedor con OPENAI_API_KEY, OPENAI_BASE_URL y OPENAI_MODEL en Variables de entorno.",
  "Models available to this computer's Qoder login (qodercli login). You can also type a model ID.":
    "Modelos disponibles para el inicio de sesión de Qoder en este equipo (qodercli login). También puedes escribir un ID de modelo.",
  "Models available to this computer's Muse Code login (or META_API_KEY). You can also type a model ID.":
    "Modelos disponibles para el inicio de sesión de Muse Code en este equipo (o META_API_KEY). También puedes escribir un ID de modelo.",
  "Models available to this computer's Devin login (devin auth login or WINDSURF_API_KEY). You can also type a model ID.":
    "Modelos disponibles para el inicio de sesión de Devin en este equipo (devin auth login o WINDSURF_API_KEY). También puedes escribir un ID de modelo.",
  "The model set in MiniMax Code's own settings on this computer, or type a model ID. MiniMax Code runs with full access: it runs commands and edits files without asking, wherever this computer's account can.":
    "El modelo configurado en los ajustes de MiniMax Code en este equipo, o escribe un ID de modelo. MiniMax Code se ejecuta con acceso total: ejecuta comandos y edita archivos sin preguntar, en cualquier lugar al que llegue la cuenta de este equipo.",
  "Models DeepSeek Harness can use on this computer, as provider/model. You can also type one. Set its DeepSeek API key in dsh's own settings on the computer, or as DEEPSEEK_API_KEY under Environment variables.":
    "Modelos que DeepSeek Harness puede usar en este equipo, como proveedor/modelo. También puedes escribir uno. Configura su clave de API de DeepSeek en los ajustes de dsh en el equipo o como DEEPSEEK_API_KEY en Variables de entorno.",
  "Models available to this computer's Antigravity login; the one Antigravity starts on is preselected. You can also type a model ID.":
    "Modelos disponibles para el inicio de sesión de Antigravity en este equipo; ya está seleccionado el que Antigravity usa al iniciar. También puedes escribir un ID de modelo.",
  // Field labels
  "API key": "Clave de API",
  "Authentication": "Autenticación",
  "API URL": "URL de la API",
  "Base URL": "URL base",
  "Claude command": "Comando de Claude",
  "Effort": "Esfuerzo de razonamiento",
  "Environment variables": "Variables de entorno",
  "Fast mode": "Modo rápido",
  "Speed": "Velocidad",
  "Faster speeds use more of your plan.": "Las velocidades más rápidas consumen más de tu plan.",
  "Standard · Default speed": "Estándar · Velocidad predeterminada",
  "Fast tier": "Nivel rápido",
  "Load local Pi extensions": "Cargar extensiones locales de Pi",
  "Model": "Modelo",
  "Model ID": "ID del modelo",
  "Provider": "Proveedor",
  "Reasoning": "Razonamiento",
  "Supports image input": "Admite entrada de imágenes",
  "Thinking effort": "Esfuerzo de pensamiento",
  "Tier": "Nivel",
  // Field hints
  "Configured uses this computer's Pi auth.json. Any other provider uses the API key you enter here.":
    "“Configurado” usa el auth.json de Pi de esta computadora. Cualquier otro proveedor usa la clave de API que ingreses aquí.",
  "Default keeps Claude Code's own provider settings on this computer. Custom uses the API URL and key below for this agent.":
    "“Predeterminado” usa la configuración de proveedor propia de Claude Code en esta computadora. “Personalizado” hace que este agente use la URL de la API y la clave de abajo.",
  "Use Bearer token for a gateway that expects an Authorization header.": "Usa Bearer token con un gateway que espera un encabezado Authorization.",
  "Context window (tokens)": "Ventana de contexto (tokens)",
  // Bottega context size
  "Context window": "Ventana de contexto",
  "Default lets Bottega choose the size.": "Con Predeterminado, Bottega decide el tamaño.",
  "Optional. Overrides the model's context window. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "Opcional. Sustituye la ventana de contexto del modelo. Déjalo vacío para usar el valor del propio modelo de la lista o el predeterminado de Raft. Un gateway puede proporcionar ambos límites automáticamente. [Más información](https://docs.raft.build/developers/gateway-model-limits/)",
  "Max output tokens": "Máximo de tokens de salida",
  "Optional. Overrides the most tokens the model may write in one reply. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "Opcional. Sustituye lo máximo que el modelo puede escribir en una respuesta. Déjalo vacío para usar el valor del propio modelo de la lista o el predeterminado de Raft. Un gateway puede proporcionar ambos límites automáticamente. [Más información](https://docs.raft.build/developers/gateway-model-limits/)",
  "Turn on only if this gateway and model accept images.":
    "Actívalo solo si este gateway y el modelo aceptan imágenes.",
  "The path or command that starts Claude Code.": "La ruta o el comando que inicia Claude Code.",
  "Faster replies, at a higher cost per token.":
    "Respuestas más rápidas, a un costo por token más alto.",
  "Load enabled Pi extensions installed on the computer running this agent. Applying changes restarts a running agent.":
    "Carga las extensiones de Pi habilitadas que estén instaladas en la computadora que ejecuta este agente. Al aplicar los cambios, se reinicia el agente si está en ejecución.",
  "Models Claude Code accepts. You can also type a model ID.":
    "Modelos que acepta Claude Code. También puedes escribir un ID de modelo.",
  "Models GitHub Copilot CLI accepts. You can also type a model ID.":
    "Modelos que acepta GitHub Copilot CLI. También puedes escribir un ID de modelo.",
  "Models available from this computer's Codex CLI. You can also type a model ID.":
    "Modelos disponibles en Codex CLI de esta computadora. También puedes escribir un ID de modelo.",
  "Models Cursor can use on this computer. You can also type a model ID.":
    "Modelos que Cursor puede usar en esta computadora. También puedes escribir un ID de modelo.",
  "Models available from this computer's Grok CLI.": "Modelos disponibles en Grok CLI de esta computadora.",
  "Models available from this computer's Kimi CLI configuration.":
    "Modelos disponibles en la configuración de Kimi CLI de esta computadora.",
  "Models available from this computer's Kimi configuration.":
    "Modelos disponibles en la configuración de Kimi de esta computadora.",
  "Models available from this computer's OpenCode configuration.":
    "Modelos disponibles en la configuración de OpenCode de esta computadora.",
  "Models available from this computer's Pi configuration. You can also type a model ID.":
    "Modelos disponibles en la configuración de Pi de esta computadora. También puedes escribir un ID de modelo.",
  "Models the selected provider offers.": "Modelos que ofrece el proveedor seleccionado.",
  "Pick a model from the list. Where the provider allows it, you can also type a model ID.": "Elige un modelo de la lista. Si el proveedor lo permite, también puedes escribir un ID de modelo.",
  // Choice descriptions. Effort level names stay English, as in the web app.
  "No reasoning": "Sin razonamiento",
  "Answers directly, without a thinking phase": "Responde directamente, sin una fase de razonamiento",
  "Very light reasoning for the fastest responses": "Razonamiento muy ligero para las respuestas más rápidas",
  "Fast responses with lighter reasoning": "Respuestas rápidas con un razonamiento más ligero",
  "Balances speed and reasoning depth for everyday tasks":
    "Equilibra velocidad y profundidad de razonamiento para las tareas diarias",
  "Greater reasoning depth for complex problems": "Mayor profundidad de razonamiento para problemas complejos",
  "Extra high reasoning depth for complex problems": "Profundidad de razonamiento muy alta para problemas complejos",
  "Maximum reasoning depth for the hardest problems":
    "Máxima profundidad de razonamiento para los problemas más difíciles",
  "Maximum reasoning with automatic task delegation": "Razonamiento máximo con delegación automática de tareas",
  "Keeps working on long tasks; consumes usage limits faster": "Sigue trabajando en tareas largas; consume los límites de uso más rápido",
  "Lower latency": "Menor latencia",
  // Generic option labels (model and provider names are never translated)
  "Auto": "Automático",
  "Configured": "Configurado",
  "Configured Default": "Predeterminado configurado",
  "Configured Default / Auto": "Predeterminado configurado / Automático",
  "API key (x-api-key)": "Clave de API (x-api-key)",
  "Bearer token (Authorization)": "Bearer token (Authorization)",
  "Custom": "Personalizado",
  "Default": "Predeterminado",
});

const PT_BR: Readonly<Record<string, string>> = Object.freeze({
  // Codex access (task #113)
  "Access":
    "Acesso",
  "Changing it restarts the agent if it's running. It won't remember the conversation in progress. Its memory and files are kept.":
    "Ao mudar, o agente reinicia se estiver em execução. Ele não vai lembrar a conversa em andamento. A memória e os arquivos dele são mantidos.",
  "Full access (default)": "Acesso total (padrão)",
  "Use this Computer's Codex config":
    "Usar a configuração do Codex deste computador",
  "No limit on where Codex can write.": "O Codex pode escrever em qualquer lugar.",
  "Codex can write only inside this agent's workspace (and a few folders Raft needs). It can still read the rest of this computer and use the network, so this doesn't separate agents from each other. Background jobs (raft proc) don't work. A git repository at the workspace root can't commit; clone repositories into a folder inside the workspace instead.":
    "O Codex só pode gravar dentro do espaço de trabalho deste agente (e em algumas pastas de que o Raft precisa). Ele ainda pode ler o resto deste computador e usar a rede, então isso não separa os agentes uns dos outros. Trabalhos em segundo plano (raft proc) não funcionam. Um repositório git na raiz do espaço de trabalho não consegue fazer commits; clone os repositórios em uma pasta dentro do espaço de trabalho.",
  "Codex follows the config.toml in this agent's Codex home: its own CODEX_HOME if you set one in its environment variables, otherwise ~/.codex of the Computer's owner. The agent can usually edit that file, so don't rely on it as a limit: choose Auto to have Raft keep Codex inside the workspace. If the config makes Codex ask for approval, the request is declined, unless Codex's auto-reviewer is on. Background jobs (raft proc) don't work.":
    "O Codex segue o config.toml da pasta do Codex deste agente: o próprio CODEX_HOME, se você definir um nas variáveis de ambiente dele, ou então o ~/.codex do dono do computador. Normalmente o agente pode editar esse arquivo, então não conte com ele como limite: escolha Automático para que o Raft mantenha o Codex dentro do espaço de trabalho. Se a configuração fizer o Codex pedir aprovação, o pedido é recusado, a menos que o revisor automático do Codex esteja ativado. Trabalhos em segundo plano (raft proc) não funcionam.",
  "Models from this computer's Qwen Code settings. You can also type a model ID. Qwen Code has no login: set its provider with OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL under Environment variables.":
    "Modelos das configurações do Qwen Code neste computador. Você também pode digitar um ID de modelo. O Qwen Code não tem login: configure o provedor com OPENAI_API_KEY, OPENAI_BASE_URL e OPENAI_MODEL em Variáveis de ambiente.",
  "Models available to this computer's Qoder login (qodercli login). You can also type a model ID.":
    "Modelos disponíveis para o login do Qoder neste computador (qodercli login). Você também pode digitar um ID de modelo.",
  "Models available to this computer's Muse Code login (or META_API_KEY). You can also type a model ID.":
    "Modelos disponíveis para o login do Muse Code neste computador (ou META_API_KEY). Você também pode digitar um ID de modelo.",
  "Models available to this computer's Devin login (devin auth login or WINDSURF_API_KEY). You can also type a model ID.":
    "Modelos disponíveis para o login do Devin neste computador (devin auth login ou WINDSURF_API_KEY). Você também pode digitar um ID de modelo.",
  "The model set in MiniMax Code's own settings on this computer, or type a model ID. MiniMax Code runs with full access: it runs commands and edits files without asking, wherever this computer's account can.":
    "O modelo definido nas configurações do próprio MiniMax Code neste computador, ou digite um ID de modelo. O MiniMax Code roda com acesso total: executa comandos e edita arquivos sem perguntar, em qualquer lugar que a conta deste computador alcance.",
  "Models DeepSeek Harness can use on this computer, as provider/model. You can also type one. Set its DeepSeek API key in dsh's own settings on the computer, or as DEEPSEEK_API_KEY under Environment variables.":
    "Modelos que o DeepSeek Harness pode usar neste computador, como provedor/modelo. Você também pode digitar um. Configure a chave de API da DeepSeek nas configurações do próprio dsh no computador ou como DEEPSEEK_API_KEY em Variáveis de ambiente.",
  "Models available to this computer's Antigravity login; the one Antigravity starts on is preselected. You can also type a model ID.":
    "Modelos disponíveis para o login do Antigravity neste computador; o que o Antigravity usa ao iniciar já vem selecionado. Você também pode digitar um ID de modelo.",
  // Field labels
  "API key": "Chave de API",
  "Authentication": "Autenticação",
  "API URL": "URL da API",
  "Base URL": "URL base",
  "Claude command": "Comando do Claude",
  "Effort": "Esforço de raciocínio",
  "Environment variables": "Variáveis de ambiente",
  "Fast mode": "Modo rápido",
  "Speed": "Velocidade",
  "Faster speeds use more of your plan.":
    "As velocidades mais rápidas consomem mais do seu plano.",
  "Standard · Default speed": "Padrão · Velocidade padrão",
  "Fast tier": "Nível rápido",
  "Load local Pi extensions": "Carregar extensões locais do Pi",
  "Model": "Modelo",
  "Model ID": "ID do modelo",
  "Provider": "Provedor",
  "Reasoning": "Raciocínio",
  "Supports image input": "Aceita entrada de imagem",
  "Thinking effort": "Esforço de pensamento",
  "Tier": "Nível",
  // Field hints
  "Configured uses this computer's Pi auth.json. Any other provider uses the API key you enter here.":
    "A opção “Configurado” usa o auth.json do Pi deste computador. Qualquer outro provedor usa a chave de API que você inserir aqui.",
  "Default keeps Claude Code's own provider settings on this computer. Custom uses the API URL and key below for this agent.":
    "A opção Padrão usa as configurações de provedor do próprio Claude Code neste computador. A opção Personalizado faz este agente usar a URL da API e a chave abaixo.",
  "Use Bearer token for a gateway that expects an Authorization header.": "Use Bearer token para um gateway que espera um cabeçalho Authorization.",
  "Context window (tokens)": "Janela de contexto (tokens)",
  // Bottega context size
  "Context window": "Janela de contexto",
  "Default lets Bottega choose the size.": "Com Padrão, o Bottega decide o tamanho.",
  "Optional. Overrides the model's context window. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "Opcional. Substitui a janela de contexto do modelo. Deixe vazio para usar o valor do próprio modelo da lista ou o padrão do Raft. Um gateway pode fornecer os dois limites automaticamente. [Saiba mais](https://docs.raft.build/developers/gateway-model-limits/)",
  "Max output tokens": "Máximo de tokens de saída",
  "Optional. Overrides the most tokens the model may write in one reply. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "Opcional. Substitui o máximo que o modelo pode escrever em uma resposta. Deixe vazio para usar o valor do próprio modelo da lista ou o padrão do Raft. Um gateway pode fornecer os dois limites automaticamente. [Saiba mais](https://docs.raft.build/developers/gateway-model-limits/)",
  "Turn on only if this gateway and model accept images.":
    "Ative somente se este gateway e o modelo aceitarem imagens.",
  "The path or command that starts Claude Code.": "O caminho ou comando que inicia o Claude Code.",
  "Faster replies, at a higher cost per token.":
    "Respostas mais rápidas, a um custo maior por token.",
  "Load enabled Pi extensions installed on the computer running this agent. Applying changes restarts a running agent.":
    "Carrega as extensões do Pi instaladas e ativadas no computador que executa este agente. Aplicar as alterações reinicia o agente, se ele estiver em execução.",
  "Models Claude Code accepts. You can also type a model ID.":
    "Modelos aceitos pelo Claude Code. Você também pode digitar um ID de modelo.",
  "Models GitHub Copilot CLI accepts. You can also type a model ID.":
    "Modelos aceitos pelo GitHub Copilot CLI. Você também pode digitar um ID de modelo.",
  "Models available from this computer's Codex CLI. You can also type a model ID.":
    "Modelos disponíveis no Codex CLI deste computador. Você também pode digitar um ID de modelo.",
  "Models Cursor can use on this computer. You can also type a model ID.":
    "Modelos que o Cursor pode usar neste computador. Você também pode digitar um ID de modelo.",
  "Models available from this computer's Grok CLI.": "Modelos disponíveis no Grok CLI deste computador.",
  "Models available from this computer's Kimi CLI configuration.":
    "Modelos disponíveis na configuração do Kimi CLI deste computador.",
  "Models available from this computer's Kimi configuration.":
    "Modelos disponíveis na configuração do Kimi deste computador.",
  "Models available from this computer's OpenCode configuration.":
    "Modelos disponíveis na configuração do OpenCode deste computador.",
  "Models available from this computer's Pi configuration. You can also type a model ID.":
    "Modelos disponíveis na configuração do Pi deste computador. Você também pode digitar um ID de modelo.",
  "Models the selected provider offers.": "Modelos oferecidos pelo provedor selecionado.",
  "Pick a model from the list. Where the provider allows it, you can also type a model ID.": "Escolha um modelo da lista. Se o provedor permitir, você também pode digitar um ID de modelo.",
  // Choice descriptions. Effort level names stay English, as in the web app.
  "No reasoning": "Sem raciocínio",
  "Answers directly, without a thinking phase": "Responde diretamente, sem uma etapa de raciocínio",
  "Very light reasoning for the fastest responses": "Raciocínio bem leve para as respostas mais rápidas",
  "Fast responses with lighter reasoning": "Respostas rápidas com raciocínio mais leve",
  "Balances speed and reasoning depth for everyday tasks":
    "Equilibra velocidade e profundidade de raciocínio para tarefas do dia a dia",
  "Greater reasoning depth for complex problems": "Raciocínio mais profundo para problemas complexos",
  "Extra high reasoning depth for complex problems": "Raciocínio extremamente profundo para problemas complexos",
  "Maximum reasoning depth for the hardest problems":
    "Profundidade máxima de raciocínio para os problemas mais difíceis",
  "Maximum reasoning with automatic task delegation": "Raciocínio máximo com delegação automática de tarefas",
  "Keeps working on long tasks; consumes usage limits faster": "Continua trabalhando em tarefas longas; consome os limites de uso mais rápido",
  "Lower latency": "Menor latência",
  // Generic option labels (model and provider names are never translated)
  "Auto": "Automático",
  "Configured": "Configurado",
  "Configured Default": "Padrão configurado",
  "Configured Default / Auto": "Padrão configurado / Automático",
  "API key (x-api-key)": "Chave de API (x-api-key)",
  "Bearer token (Authorization)": "Bearer token (Authorization)",
  "Custom": "Personalizado",
  "Default": "Padrão",
});

const RU: Readonly<Record<string, string>> = Object.freeze({
  // Codex access (task #113)
  "Access":
    "Доступ",
  "Changing it restarts the agent if it's running. It won't remember the conversation in progress. Its memory and files are kept.":
    "После изменения работающий агент перезапустится. Он не будет помнить текущий разговор. Его память и файлы сохранятся.",
  "Full access (default)": "Полный доступ (по умолчанию)",
  "Use this Computer's Codex config":
    "Использовать настройки Codex этого компьютера",
  "No limit on where Codex can write.": "Codex может записывать куда угодно.",
  "Codex can write only inside this agent's workspace (and a few folders Raft needs). It can still read the rest of this computer and use the network, so this doesn't separate agents from each other. Background jobs (raft proc) don't work. A git repository at the workspace root can't commit; clone repositories into a folder inside the workspace instead.":
    "Codex может записывать только в рабочую область этого агента (и в несколько папок, нужных Raft). Остальное на этом компьютере он по-прежнему может читать и может пользоваться сетью, поэтому агенты не отделены друг от друга. Фоновые задачи (raft proc) не работают. Репозиторий git в корне рабочей области не может делать коммиты; клонируйте репозитории в папку внутри рабочей области.",
  "Codex follows the config.toml in this agent's Codex home: its own CODEX_HOME if you set one in its environment variables, otherwise ~/.codex of the Computer's owner. The agent can usually edit that file, so don't rely on it as a limit: choose Auto to have Raft keep Codex inside the workspace. If the config makes Codex ask for approval, the request is declined, unless Codex's auto-reviewer is on. Background jobs (raft proc) don't work.":
    "Codex следует config.toml в домашней папке Codex этого агента: его собственному CODEX_HOME, если вы задали его в переменных окружения, иначе ~/.codex владельца компьютера. Обычно агент может изменить этот файл, поэтому не считайте его ограничением: выберите «Авто», чтобы Raft держал Codex в рабочей области. Если конфигурация заставляет Codex запрашивать одобрение, запрос отклоняется, если только не включена автопроверка Codex. Фоновые задачи (raft proc) не работают.",
  "Models from this computer's Qwen Code settings. You can also type a model ID. Qwen Code has no login: set its provider with OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL under Environment variables.":
    "Модели из настроек Qwen Code на этом компьютере. Можно также ввести ID модели. Входа в Qwen Code нет: задайте провайдера через OPENAI_API_KEY, OPENAI_BASE_URL и OPENAI_MODEL в разделе «Переменные окружения».",
  "Models available to this computer's Qoder login (qodercli login). You can also type a model ID.":
    "Модели, доступные аккаунту Qoder, под которым выполнен вход на этом компьютере (qodercli login). Можно также ввести ID модели.",
  "Models available to this computer's Muse Code login (or META_API_KEY). You can also type a model ID.":
    "Модели, доступные для входа Muse Code на этом компьютере (или через META_API_KEY). Можно также ввести ID модели.",
  "Models available to this computer's Devin login (devin auth login or WINDSURF_API_KEY). You can also type a model ID.":
    "Модели, доступные для входа Devin на этом компьютере (devin auth login или WINDSURF_API_KEY). Можно также ввести ID модели.",
  "The model set in MiniMax Code's own settings on this computer, or type a model ID. MiniMax Code runs with full access: it runs commands and edits files without asking, wherever this computer's account can.":
    "Модель из собственных настроек MiniMax Code на этом компьютере, или введите ID модели. MiniMax Code работает с полным доступом: выполняет команды и изменяет файлы без запроса, везде, куда есть доступ у учётной записи этого компьютера.",
  "Models DeepSeek Harness can use on this computer, as provider/model. You can also type one. Set its DeepSeek API key in dsh's own settings on the computer, or as DEEPSEEK_API_KEY under Environment variables.":
    "Модели, которые DeepSeek Harness может использовать на этом компьютере, в формате провайдер/модель. Можно также ввести свою. Задайте ключ API DeepSeek в настройках самого dsh на компьютере или через DEEPSEEK_API_KEY в разделе «Переменные окружения».",
  "Models available to this computer's Antigravity login; the one Antigravity starts on is preselected. You can also type a model ID.":
    "Модели, доступные аккаунту Antigravity, под которым выполнен вход на этом компьютере; модель, с которой Antigravity запускается, уже выбрана. Можно также ввести ID модели.",
  // Field labels
  "API key": "Ключ API",
  "Authentication": "Аутентификация",
  "API URL": "URL API",
  "Base URL": "Базовый URL",
  "Claude command": "Команда Claude",
  "Effort": "Глубина рассуждений",
  "Environment variables": "Переменные окружения",
  "Fast mode": "Быстрый режим",
  "Speed": "Скорость",
  "Faster speeds use more of your plan.": "Чем быстрее режим, тем больше расходуется тариф.",
  "Standard · Default speed": "Стандартный · Скорость по умолчанию",
  "Fast tier": "Быстрый уровень",
  "Load local Pi extensions": "Загружать локальные расширения Pi",
  "Model": "Модель",
  "Model ID": "ID модели",
  "Provider": "Провайдер",
  "Reasoning": "Рассуждения",
  "Supports image input": "Поддерживает ввод изображений",
  "Thinking effort": "Глубина размышлений",
  "Tier": "Уровень",
  // Field hints
  "Configured uses this computer's Pi auth.json. Any other provider uses the API key you enter here.":
    "Вариант «Настроенный» использует файл auth.json Pi на этом компьютере. Любой другой провайдер использует ключ API, указанный здесь.",
  "Default keeps Claude Code's own provider settings on this computer. Custom uses the API URL and key below for this agent.":
    "Вариант «По умолчанию» использует собственные настройки провайдера Claude Code на этом компьютере. Вариант «Пользовательский» задаёт этому агенту URL API и ключ, указанные ниже.",
  "Use Bearer token for a gateway that expects an Authorization header.": "Выберите Bearer token, если шлюз ожидает заголовок Authorization.",
  "Context window (tokens)": "Контекстное окно (токены)",
  // Bottega context size
  "Context window": "Контекстное окно",
  "Default lets Bottega choose the size.": "«По умолчанию» оставляет выбор размера за Bottega.",
  "Optional. Overrides the model's context window. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "Необязательно. Заменяет контекстное окно модели. Оставьте пустым, чтобы использовать значение самой модели из списка или значение Raft по умолчанию. Шлюз может передавать оба лимита автоматически. [Подробнее](https://docs.raft.build/developers/gateway-model-limits/)",
  "Max output tokens": "Максимум токенов в ответе",
  "Optional. Overrides the most tokens the model may write in one reply. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "Необязательно. Заменяет, сколько токенов модель может написать в одном ответе. Оставьте пустым, чтобы использовать значение самой модели из списка или значение Raft по умолчанию. Шлюз может передавать оба лимита автоматически. [Подробнее](https://docs.raft.build/developers/gateway-model-limits/)",
  "Turn on only if this gateway and model accept images.":
    "Включайте, только если этот шлюз и модель принимают изображения.",
  "The path or command that starts Claude Code.":
    "Путь или команда, которая запускает Claude Code.",
  "Faster replies, at a higher cost per token.": "Ответы быстрее, но каждый токен стоит дороже.",
  "Load enabled Pi extensions installed on the computer running this agent. Applying changes restarts a running agent.":
    "Будут загружены включённые расширения Pi, установленные на компьютере, где работает этот агент. Если агент запущен, применение изменений перезапустит его.",
  "Models Claude Code accepts. You can also type a model ID.":
    "Модели, которые поддерживает Claude Code. Можно также ввести ID модели.",
  "Models GitHub Copilot CLI accepts. You can also type a model ID.":
    "Модели, которые поддерживает GitHub Copilot CLI. Можно также ввести ID модели.",
  "Models available from this computer's Codex CLI. You can also type a model ID.":
    "Модели, доступные в Codex CLI на этом компьютере. Можно также ввести ID модели.",
  "Models Cursor can use on this computer. You can also type a model ID.":
    "Модели, которые Cursor может использовать на этом компьютере. Можно также ввести ID модели.",
  "Models available from this computer's Grok CLI.": "Модели, доступные в Grok CLI на этом компьютере.",
  "Models available from this computer's Kimi CLI configuration.":
    "Модели, доступные в конфигурации Kimi CLI на этом компьютере.",
  "Models available from this computer's Kimi configuration.":
    "Модели, доступные в конфигурации Kimi на этом компьютере.",
  "Models available from this computer's OpenCode configuration.":
    "Модели, доступные в конфигурации OpenCode на этом компьютере.",
  "Models available from this computer's Pi configuration. You can also type a model ID.":
    "Модели, доступные в конфигурации Pi на этом компьютере. Можно также ввести ID модели.",
  "Models the selected provider offers.": "Модели, которые предлагает выбранный провайдер.",
  "Pick a model from the list. Where the provider allows it, you can also type a model ID.": "Выберите модель из списка. Если провайдер это позволяет, можно также ввести ID модели.",
  // Choice descriptions. Effort level names stay English, as in the web app.
  "No reasoning": "Без рассуждений",
  "Answers directly, without a thinking phase": "Отвечает сразу, без этапа размышлений",
  "Very light reasoning for the fastest responses": "Минимальные рассуждения для самых быстрых ответов",
  "Fast responses with lighter reasoning": "Быстрые ответы с неглубокими рассуждениями",
  "Balances speed and reasoning depth for everyday tasks":
    "Баланс скорости и глубины рассуждений для повседневных задач",
  "Greater reasoning depth for complex problems": "Более глубокие рассуждения для сложных задач",
  "Extra high reasoning depth for complex problems": "Очень глубокие рассуждения для сложных задач",
  "Maximum reasoning depth for the hardest problems":
    "Максимально глубокие рассуждения для самых трудных задач",
  "Maximum reasoning with automatic task delegation": "Максимальная глубина рассуждений и автоматическое делегирование задач",
  "Keeps working on long tasks; consumes usage limits faster": "Продолжает работу над длинными задачами; быстрее расходует лимиты использования",
  "Lower latency": "Меньшая задержка",
  // Generic option labels (model and provider names are never translated)
  "Auto": "Авто",
  "Configured": "Настроенный",
  "Configured Default": "По умолчанию из настроек",
  "Configured Default / Auto": "По умолчанию из настроек / Авто",
  "API key (x-api-key)": "Ключ API (x-api-key)",
  "Bearer token (Authorization)": "Bearer token (Authorization)",
  "Custom": "Пользовательский",
  "Default": "По умолчанию",
});

const KO: Readonly<Record<string, string>> = Object.freeze({
  // Codex access (task #113)
  "Access":
    "접근 권한",
  "Changing it restarts the agent if it's running. It won't remember the conversation in progress. Its memory and files are kept.":
    "바꾸면 실행 중인 에이전트가 다시 시작돼요. 진행 중인 대화는 기억하지 못해요. 메모리와 파일은 유지돼요.",
  "Full access (default)": "전체 접근(기본값)",
  "Use this Computer's Codex config":
    "이 컴퓨터의 Codex 설정 사용",
  "No limit on where Codex can write.": "Codex가 쓸 수 있는 위치에 제한이 없어요.",
  "Codex can write only inside this agent's workspace (and a few folders Raft needs). It can still read the rest of this computer and use the network, so this doesn't separate agents from each other. Background jobs (raft proc) don't work. A git repository at the workspace root can't commit; clone repositories into a folder inside the workspace instead.":
    "Codex는 이 에이전트의 작업 공간(과 Raft에 필요한 일부 폴더) 안에만 쓸 수 있어요. 이 컴퓨터의 나머지 부분은 여전히 읽을 수 있고 네트워크도 쓸 수 있어서, 에이전트끼리 분리되지는 않아요. 백그라운드 작업(raft proc)은 작동하지 않아요. 작업 공간 루트에 있는 git 저장소는 커밋할 수 없으니, 저장소는 작업 공간 안의 폴더에 클론하세요.",
  "Codex follows the config.toml in this agent's Codex home: its own CODEX_HOME if you set one in its environment variables, otherwise ~/.codex of the Computer's owner. The agent can usually edit that file, so don't rely on it as a limit: choose Auto to have Raft keep Codex inside the workspace. If the config makes Codex ask for approval, the request is declined, unless Codex's auto-reviewer is on. Background jobs (raft proc) don't work.":
    "Codex는 이 에이전트의 Codex 홈에 있는 config.toml을 따라요. 환경 변수에 CODEX_HOME을 설정했다면 그것을, 아니면 컴퓨터 소유자의 ~/.codex를 써요. 에이전트가 보통 이 파일을 고칠 수 있으니 제한으로 믿지 마세요. Raft가 Codex를 작업 공간 안에 두길 원하면 '자동'을 선택하세요. 설정 때문에 Codex가 승인을 요청하면 그 요청은 거절돼요. 단, Codex의 자동 검토가 켜져 있으면 예외예요. 백그라운드 작업(raft proc)은 작동하지 않아요.",
  "Models from this computer's Qwen Code settings. You can also type a model ID. Qwen Code has no login: set its provider with OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL under Environment variables.":
    "이 컴퓨터의 Qwen Code 설정에 있는 모델입니다. 모델 ID를 직접 입력할 수도 있습니다. Qwen Code에는 로그인이 없습니다. 환경 변수의 OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL로 공급자를 설정하세요.",
  "Models available to this computer's Qoder login (qodercli login). You can also type a model ID.":
    "이 컴퓨터의 Qoder 로그인(qodercli login)으로 사용할 수 있는 모델입니다. 모델 ID를 직접 입력할 수도 있습니다.",
  "Models available to this computer's Muse Code login (or META_API_KEY). You can also type a model ID.":
    "이 컴퓨터의 Muse Code 로그인(또는 META_API_KEY)으로 사용할 수 있는 모델입니다. 모델 ID를 직접 입력할 수도 있습니다.",
  "Models available to this computer's Devin login (devin auth login or WINDSURF_API_KEY). You can also type a model ID.":
    "이 컴퓨터의 Devin 로그인(devin auth login 또는 WINDSURF_API_KEY)으로 사용할 수 있는 모델입니다. 모델 ID를 직접 입력할 수도 있습니다.",
  "The model set in MiniMax Code's own settings on this computer, or type a model ID. MiniMax Code runs with full access: it runs commands and edits files without asking, wherever this computer's account can.":
    "이 컴퓨터의 MiniMax Code 자체 설정에 있는 모델입니다. 모델 ID를 직접 입력할 수도 있습니다. MiniMax Code는 전체 권한으로 실행됩니다. 묻지 않고 명령을 실행하고 파일을 수정하며, 이 컴퓨터 계정이 접근할 수 있는 모든 곳이 대상입니다.",
  "Models DeepSeek Harness can use on this computer, as provider/model. You can also type one. Set its DeepSeek API key in dsh's own settings on the computer, or as DEEPSEEK_API_KEY under Environment variables.":
    "이 컴퓨터의 DeepSeek Harness가 사용할 수 있는 모델입니다(provider/model 형식). 직접 입력할 수도 있습니다. DeepSeek API 키는 컴퓨터에서 dsh 자체 설정에 저장하거나 환경 변수의 DEEPSEEK_API_KEY로 설정하세요.",
  "Models available to this computer's Antigravity login; the one Antigravity starts on is preselected. You can also type a model ID.":
    "이 컴퓨터의 Antigravity 로그인으로 사용할 수 있는 모델입니다. Antigravity가 시작할 때 쓰는 모델이 미리 선택되어 있습니다. 모델 ID를 직접 입력할 수도 있습니다.",
  // Field labels
  "API key": "API 키",
  "Authentication": "인증",
  "API URL": "API URL",
  "Base URL": "Base URL",
  "Claude command": "Claude 명령어",
  "Effort": "추론 강도",
  "Environment variables": "환경 변수",
  "Fast mode": "빠른 모드",
  "Speed": "속도",
  "Faster speeds use more of your plan.": "빠를수록 요금제 사용량이 더 많아요.",
  "Standard · Default speed": "표준 · 기본 속도",
  "Fast tier": "빠른 티어",
  "Load local Pi extensions": "로컬 Pi 확장 불러오기",
  "Model": "모델",
  "Model ID": "모델 ID",
  "Provider": "제공업체",
  "Reasoning": "추론 강도",
  "Supports image input": "이미지 입력 지원",
  "Thinking effort": "사고 강도",
  "Tier": "티어",
  // Field hints
  "Configured uses this computer's Pi auth.json. Any other provider uses the API key you enter here.":
    "‘설정됨’은 이 컴퓨터의 Pi auth.json을 사용해요. 다른 제공업체는 여기에 입력한 API 키를 사용해요.",
  "Default keeps Claude Code's own provider settings on this computer. Custom uses the API URL and key below for this agent.":
    "기본값은 이 컴퓨터에 있는 Claude Code 자체의 제공업체 설정을 사용해요. 사용자 지정은 이 에이전트가 아래에 입력한 API URL과 키를 사용해요.",
  "Use Bearer token for a gateway that expects an Authorization header.": "Authorization 헤더를 요구하는 게이트웨이에는 Bearer token을 선택하세요.",
  "Context window (tokens)": "컨텍스트 창(토큰)",
  // Bottega context size
  "Context window": "컨텍스트 창",
  "Default lets Bottega choose the size.": "기본값이면 Bottega가 크기를 정해요.",
  "Optional. Overrides the model's context window. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "선택 사항. 이 모델의 컨텍스트 창을 덮어씁니다. 비워 두면 목록에 있는 모델 자체의 값이나 Raft 기본값을 씁니다. 게이트웨이가 두 한도를 자동으로 제공할 수 있습니다. [자세히 알아보기](https://docs.raft.build/developers/gateway-model-limits/)",
  "Max output tokens": "최대 출력 토큰",
  "Optional. Overrides the most tokens the model may write in one reply. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "선택 사항. 모델이 한 번 답할 때 쓸 수 있는 최대 토큰 수를 덮어씁니다. 비워 두면 목록에 있는 모델 자체의 값이나 Raft 기본값을 씁니다. 게이트웨이가 두 한도를 자동으로 제공할 수 있습니다. [자세히 알아보기](https://docs.raft.build/developers/gateway-model-limits/)",
  "Turn on only if this gateway and model accept images.": "이 게이트웨이와 모델이 이미지를 받을 때만 켜세요.",
  "The path or command that starts Claude Code.": "Claude Code를 실행하는 경로 또는 명령어예요.",
  "Faster replies, at a higher cost per token.": "응답이 빨라지지만 토큰당 비용이 더 높아요.",
  "Load enabled Pi extensions installed on the computer running this agent. Applying changes restarts a running agent.":
    "이 에이전트를 실행하는 컴퓨터에 설치되어 있고 활성화된 Pi 확장을 불러와요. 변경 사항을 적용하면 실행 중인 에이전트가 다시 시작돼요.",
  "Models Claude Code accepts. You can also type a model ID.": "Claude Code에서 사용할 수 있는 모델이에요. 모델 ID를 직접 입력할 수도 있어요.",
  "Models GitHub Copilot CLI accepts. You can also type a model ID.": "GitHub Copilot CLI에서 사용할 수 있는 모델이에요. 모델 ID를 직접 입력할 수도 있어요.",
  "Models available from this computer's Codex CLI. You can also type a model ID.":
    "이 컴퓨터의 Codex CLI에서 사용할 수 있는 모델이에요. 모델 ID를 직접 입력할 수도 있어요.",
  "Models Cursor can use on this computer. You can also type a model ID.":
    "이 컴퓨터에서 Cursor가 사용할 수 있는 모델이에요. 모델 ID를 직접 입력할 수도 있어요.",
  "Models available from this computer's Grok CLI.": "이 컴퓨터의 Grok CLI에서 사용할 수 있는 모델이에요.",
  "Models available from this computer's Kimi CLI configuration.": "이 컴퓨터의 Kimi CLI 설정에서 사용할 수 있는 모델이에요.",
  "Models available from this computer's Kimi configuration.": "이 컴퓨터의 Kimi 설정에서 사용할 수 있는 모델이에요.",
  "Models available from this computer's OpenCode configuration.": "이 컴퓨터의 OpenCode 설정에서 사용할 수 있는 모델이에요.",
  "Models available from this computer's Pi configuration. You can also type a model ID.":
    "이 컴퓨터의 Pi 설정에서 사용할 수 있는 모델이에요. 모델 ID를 직접 입력할 수도 있어요.",
  "Models the selected provider offers.": "선택한 제공업체가 제공하는 모델이에요.",
  "Pick a model from the list. Where the provider allows it, you can also type a model ID.": "목록에서 모델을 선택하세요. 제공업체가 허용하면 모델 ID를 직접 입력할 수도 있습니다.",
  // Choice descriptions. Effort level names stay English, as in the web app.
  "No reasoning": "추론 안 함",
  "Answers directly, without a thinking phase": "생각 단계 없이 바로 답해요",
  "Very light reasoning for the fastest responses": "아주 가벼운 추론으로 가장 빠르게 응답해요",
  "Fast responses with lighter reasoning": "가벼운 추론으로 빠르게 응답해요",
  "Balances speed and reasoning depth for everyday tasks": "일상적인 작업에 맞게 속도와 추론 깊이의 균형을 맞춰요",
  "Greater reasoning depth for complex problems": "복잡한 문제를 더 깊이 추론해요",
  "Extra high reasoning depth for complex problems": "복잡한 문제를 훨씬 더 깊이 추론해요",
  "Maximum reasoning depth for the hardest problems": "가장 어려운 문제를 최대한 깊이 추론해요",
  "Maximum reasoning with automatic task delegation": "최대 수준으로 추론하고 작업을 자동으로 위임해요",
  "Keeps working on long tasks; consumes usage limits faster": "긴 작업을 계속 이어서 해요. 사용 한도를 더 빨리 소모해요",
  "Lower latency": "더 낮은 지연 시간",
  // Generic option labels (model and provider names are never translated)
  "Auto": "자동",
  "Configured": "설정됨",
  "Configured Default": "설정된 기본값",
  "Configured Default / Auto": "설정된 기본값 / 자동",
  "API key (x-api-key)": "API 키 (x-api-key)",
  "Bearer token (Authorization)": "Bearer token (Authorization)",
  "Custom": "사용자 지정",
  "Default": "기본값",
});

const ZH_TW: Readonly<Record<string, string>> = Object.freeze({
  // Codex access (task #113)
  "Access":
    "存取權限",
  "Changing it restarts the agent if it's running. It won't remember the conversation in progress. Its memory and files are kept.":
    "變更後，執行中的 Agent 會重新啟動。它不會記得正在進行的對話，記憶和檔案都會保留。",
  "Full access (default)": "完全存取（預設）",
  "Use this Computer's Codex config":
    "使用這台電腦的 Codex 設定",
  "No limit on where Codex can write.": "不限制 Codex 可以寫入的位置。",
  "Codex can write only inside this agent's workspace (and a few folders Raft needs). It can still read the rest of this computer and use the network, so this doesn't separate agents from each other. Background jobs (raft proc) don't work. A git repository at the workspace root can't commit; clone repositories into a folder inside the workspace instead.":
    "Codex 只能在這個 Agent 的工作區（以及 Raft 需要的少數資料夾）內寫入。它仍能讀取這台電腦上的其他內容並使用網路，所以這不會把 Agent 彼此隔開。背景工作（raft proc）無法使用。位於工作區根目錄的 git 儲存庫無法提交；請把儲存庫複製到工作區內的某個資料夾中。",
  "Codex follows the config.toml in this agent's Codex home: its own CODEX_HOME if you set one in its environment variables, otherwise ~/.codex of the Computer's owner. The agent can usually edit that file, so don't rely on it as a limit: choose Auto to have Raft keep Codex inside the workspace. If the config makes Codex ask for approval, the request is declined, unless Codex's auto-reviewer is on. Background jobs (raft proc) don't work.":
    "Codex 依照這個 Agent 的 Codex 主目錄中的 config.toml 執行：如果你在它的環境變數中設定了 CODEX_HOME，就用它自己的；否則使用這台電腦擁有者的 ~/.codex。Agent 通常可以修改這個檔案，所以不要把它當作限制：如果希望 Raft 把 Codex 限制在工作區內，請選擇「自動」。如果該設定讓 Codex 請求核准，請求會被拒絕，除非開啟了 Codex 的自動審查。背景工作（raft proc）無法使用。",
  "Models from this computer's Qwen Code settings. You can also type a model ID. Qwen Code has no login: set its provider with OPENAI_API_KEY, OPENAI_BASE_URL and OPENAI_MODEL under Environment variables.":
    "這台電腦上 Qwen Code 設定裡的模型。也可以直接填寫模型 ID。Qwen Code 沒有登入：在環境變數裡用 OPENAI_API_KEY、OPENAI_BASE_URL 和 OPENAI_MODEL 設定它的模型服務。",
  "Models available to this computer's Qoder login (qodercli login). You can also type a model ID.":
    "這台電腦上 Qoder 登入（qodercli login）可用的模型。也可以直接填寫模型 ID。",
  "Models available to this computer's Muse Code login (or META_API_KEY). You can also type a model ID.":
    "這台電腦上 Muse Code 登入（或 META_API_KEY）可用的模型。也可以直接填寫模型 ID。",
  "Models available to this computer's Devin login (devin auth login or WINDSURF_API_KEY). You can also type a model ID.":
    "這台電腦上 Devin 登入（devin auth login 或 WINDSURF_API_KEY）可用的模型。也可以直接填寫模型 ID。",
  "The model set in MiniMax Code's own settings on this computer, or type a model ID. MiniMax Code runs with full access: it runs commands and edits files without asking, wherever this computer's account can.":
    "使用這台電腦上 MiniMax Code 自己設定裡的模型，也可以直接填寫模型 ID。MiniMax Code 以完整權限執行：它會直接執行命令和修改檔案，不會先詢問，凡是這台電腦的帳戶能存取的地方都可以。",
  "Models DeepSeek Harness can use on this computer, as provider/model. You can also type one. Set its DeepSeek API key in dsh's own settings on the computer, or as DEEPSEEK_API_KEY under Environment variables.":
    "這台電腦上 DeepSeek Harness 可用的模型，格式為 provider/model。也可以直接填寫。DeepSeek API 金鑰在這台電腦上 dsh 自己的設定裡設定，或在環境變數裡設定 DEEPSEEK_API_KEY。",
  "Models available to this computer's Antigravity login; the one Antigravity starts on is preselected. You can also type a model ID.":
    "這台電腦上 Antigravity 登入可用的模型，已預選 Antigravity 預設啟動的那個。也可以直接填寫模型 ID。",
  // Field labels
  "API key": "API 金鑰",
  "Authentication": "驗證",
  "API URL": "API URL",
  "Base URL": "Base URL",
  "Claude command": "Claude 指令",
  "Effort": "推理強度",
  "Environment variables": "環境變數",
  "Fast mode": "快速模式",
  "Speed": "速度",
  "Faster speeds use more of your plan.": "越快的檔位消耗的方案額度越多。",
  "Standard · Default speed": "標準 · 預設速度",
  "Fast tier": "快速方案",
  "Load local Pi extensions": "載入本機 Pi 擴充功能",
  "Model": "模型",
  "Model ID": "模型 ID",
  "Provider": "供應商",
  "Reasoning": "推理強度",
  "Supports image input": "支援圖片輸入",
  "Thinking effort": "思考強度",
  "Tier": "方案",
  // Field hints
  "Configured uses this computer's Pi auth.json. Any other provider uses the API key you enter here.":
    "選擇「已設定」時，使用這台電腦上的 Pi auth.json。選擇其他供應商時，使用你在此輸入的 API 金鑰。",
  "Default keeps Claude Code's own provider settings on this computer. Custom uses the API URL and key below for this agent.":
    "選擇「預設」時，使用這台電腦上 Claude Code 自己的供應商設定。選擇「自訂」時，這個 Agent 會使用下方填寫的 API URL 和金鑰。",
  "Use Bearer token for a gateway that expects an Authorization header.": "閘道要求 Authorization 標頭時，請選擇 Bearer token。",
  "Context window (tokens)": "上下文視窗（token）",
  // Bottega context size
  "Context window": "上下文視窗",
  "Default lets Bottega choose the size.": "選擇「預設」則由 Bottega 決定大小。",
  "Optional. Overrides the model's context window. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "選填。覆寫此模型的上下文視窗。留空則使用清單中此模型本身的值，或 Raft 的預設值。閘道可以自動提供這兩個上限。[瞭解詳情](https://docs.raft.build/developers/gateway-model-limits/)",
  "Max output tokens": "單次最大輸出 token",
  "Optional. Overrides the most tokens the model may write in one reply. Leave empty to use the listed model's own value or Raft's default. A gateway can provide both limits automatically. [Learn more](https://docs.raft.build/developers/gateway-model-limits/)":
    "選填。覆寫模型一次回覆最多能寫的 token 數。留空則使用清單中此模型本身的值，或 Raft 的預設值。閘道可以自動提供這兩個上限。[瞭解詳情](https://docs.raft.build/developers/gateway-model-limits/)",
  "Turn on only if this gateway and model accept images.": "僅在此 gateway 與模型接受圖片時啟用。",
  "The path or command that starts Claude Code.": "啟動 Claude Code 的路徑或指令。",
  "Faster replies, at a higher cost per token.": "回覆更快，但每個 Token 的成本較高。",
  "Load enabled Pi extensions installed on the computer running this agent. Applying changes restarts a running agent.":
    "載入執行此 Agent 的電腦上已安裝並啟用的 Pi 擴充功能。套用變更會重新啟動執行中的 Agent。",
  "Models Claude Code accepts. You can also type a model ID.": "Claude Code 支援的模型。你也可以直接輸入模型 ID。",
  "Models GitHub Copilot CLI accepts. You can also type a model ID.": "GitHub Copilot CLI 支援的模型。你也可以直接輸入模型 ID。",
  "Models available from this computer's Codex CLI. You can also type a model ID.":
    "這台電腦的 Codex CLI 可用的模型。你也可以直接輸入模型 ID。",
  "Models Cursor can use on this computer. You can also type a model ID.":
    "這台電腦上 Cursor 可用的模型。你也可以直接輸入模型 ID。",
  "Models available from this computer's Grok CLI.": "這台電腦的 Grok CLI 可用的模型。",
  "Models available from this computer's Kimi CLI configuration.": "這台電腦的 Kimi CLI 設定中可用的模型。",
  "Models available from this computer's Kimi configuration.": "這台電腦的 Kimi 設定中可用的模型。",
  "Models available from this computer's OpenCode configuration.": "這台電腦的 OpenCode 設定中可用的模型。",
  "Models available from this computer's Pi configuration. You can also type a model ID.":
    "這台電腦的 Pi 設定中可用的模型。你也可以直接輸入模型 ID。",
  "Models the selected provider offers.": "所選供應商提供的模型。",
  "Pick a model from the list. Where the provider allows it, you can also type a model ID.": "請從清單中選擇模型。供應商支援時，也可以直接輸入模型 ID。",
  // Choice descriptions. Effort level names stay English, as in the web app.
  "No reasoning": "不推理",
  "Answers directly, without a thinking phase": "直接回答，不經過思考階段",
  "Very light reasoning for the fastest responses": "極少量推理，回應最快",
  "Fast responses with lighter reasoning": "回應快速，推理較輕量",
  "Balances speed and reasoning depth for everyday tasks": "兼顧速度與推理深度，適合日常任務",
  "Greater reasoning depth for complex problems": "為複雜問題提供更深入的推理",
  "Extra high reasoning depth for complex problems": "為複雜問題提供極深入的推理",
  "Maximum reasoning depth for the hardest problems": "為最困難的問題提供最高推理深度",
  "Maximum reasoning with automatic task delegation": "最高推理深度，並自動委派任務",
  "Keeps working on long tasks; consumes usage limits faster": "長任務持續工作，額度消耗更快",
  "Lower latency": "延遲更低",
  // Generic option labels (model and provider names are never translated)
  "Auto": "自動",
  "Configured": "已設定",
  "Configured Default": "已設定的預設值",
  "Configured Default / Auto": "已設定的預設值 / 自動",
  "API key (x-api-key)": "API 金鑰（x-api-key）",
  "Bearer token (Authorization)": "Bearer token（Authorization）",
  "Custom": "自訂",
  "Default": "預設",
});

const TRANSLATIONS: Readonly<Record<Exclude<RuntimeFormCopyLocale, "en">, Readonly<Record<string, string>>>> = Object.freeze({
  es: ES,
  "pt-br": PT_BR,
  ru: RU,
  "zh-cn": ZH_CN,
  ja: JA,
  ko: KO,
  "zh-tw": ZH_TW,
});

/** The zh-CN table, for tests that check every shipped string has a translation. */
export const RUNTIME_FORM_V2_ZH_CN_COPY = ZH_CN;

/** Every non-English table, for tests that check the tables translate the same strings. */
export const RUNTIME_FORM_V2_COPY_TABLES = TRANSLATIONS;

/**
 * The copy language for an `Accept-Language` header: the highest-q range that
 * names a language we have a catalog for (the shared display-locale matcher:
 * Chinese by script, `pt-PT` takes the Brazilian table), else English.
 */
export function runtimeFormCopyLocale(acceptLanguage: string | undefined): RuntimeFormCopyLocale {
  if (!acceptLanguage) return "en";
  const ranges = acceptLanguage
    .split(",")
    .map((part, index) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith("q="));
      const quality = q === undefined ? 1 : Number(q.slice(2));
      return { tag: tag.trim(), quality: Number.isFinite(quality) ? quality : 0, index };
    })
    .filter((range) => range.tag !== "" && range.quality > 0)
    .sort((a, b) => b.quality - a.quality || a.index - b.index);
  for (const { tag } of ranges) {
    const locale = matchDisplayLocale(tag);
    if (locale) return locale;
  }
  return "en";
}

function translate(text: string, table: Readonly<Record<string, string>>): string {
  return Object.hasOwn(table, text) ? table[text] : text;
}

/** The form with its display copy in `locale`; English returns the form unchanged. */
export function localizeRuntimeFormV2<T extends RuntimeFormV2Definition>(form: T, locale: RuntimeFormCopyLocale): T {
  if (locale === "en") return form;
  const table = TRANSLATIONS[locale];
  const localization = form.uiSchema?.localization;
  if (!localization) return form;
  const localized = structuredClone(form);
  for (const copy of Object.values(localized.uiSchema!.localization!)) {
    if (typeof copy.label === "string") copy.label = translate(copy.label, table);
    if (typeof copy.hint === "string") copy.hint = translate(copy.hint, table);
    if (typeof copy.placeholder === "string") copy.placeholder = translate(copy.placeholder, table);
    for (const choice of Object.values(copy.choices ?? {})) {
      choice.label = translate(choice.label, table);
      if (typeof choice.description === "string") choice.description = translate(choice.description, table);
    }
  }
  return localized;
}

function localizeOptions(options: RuntimeFormV2Option[], table: Readonly<Record<string, string>>): RuntimeFormV2Option[] {
  return options.map((option) => (
    typeof option.label === "string" ? { ...option, label: translate(option.label, table) } : option
  ));
}

/** The option source with its generic option labels in `locale`; values never change. */
export function localizeRuntimeFormV2OptionSource<T extends { options?: unknown; optionsByValue?: unknown; unavailableOptions?: unknown }>(
  source: T,
  locale: RuntimeFormCopyLocale,
): T {
  if (locale === "en") return source;
  const table = TRANSLATIONS[locale];
  const localized = { ...source };
  if (Array.isArray(source.options)) {
    localized.options = localizeOptions(source.options as RuntimeFormV2Option[], table);
  }
  if (source.optionsByValue && typeof source.optionsByValue === "object") {
    localized.optionsByValue = Object.fromEntries(
      Object.entries(source.optionsByValue as Record<string, RuntimeFormV2Option[]>).map(([value, options]) => [
        value,
        Array.isArray(options) ? localizeOptions(options, table) : options,
      ]),
    );
  }
  return localized;
}

/** Marks a localized response so caches keep one copy per language. */
export function setRuntimeFormCopyHeaders(res: Response, locale: RuntimeFormCopyLocale): void {
  res.setHeader("Content-Language", displayLocaleTag(locale));
  res.vary("Accept-Language");
}
