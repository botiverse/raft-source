// The copy of Raft's first-party action cards (`action-card.v1`), with a
// template per display locale. A card is broadcast to a whole channel, so it
// carries its translations (actionCardSpec.ts, Msg); this table is where the
// server's builders (actionCardSpecBuilder.ts) take them from.
//
// The web catalogs (packages/web/src/i18n/messages) are the source of this
// copy, and this table mirrors them by id: `source` is the web id an entry
// copies, and the web test actionCardMessages.parity checks every entry
// against it in every locale, so the two cannot drift. The conversion: a
// web id that already has an action-card key shape keeps it, any other gets
// `actionCard.` in front; the web's rich-text `<n>` tags are dropped (the
// client styles params itself); an ICU plural becomes one key per branch
// (`<key>.one`, `<key>.other`, `#` -> `{param}`), and actionCardPluralMsg
// picks the branch per locale as formatjs does. The keys are English's
// branches plus any locale's `one`/`other`; another branch (Russian
// `few`/`many`) falls back to `<key>.other`, so that text reads right for any
// count. A locale the web catalog
// lacks is absent here (the client shows English). `source: null` is
// server-only copy, which has no web id: it is translated here, and a locale
// an entry lacks shows English.

import type { ActionCardSpecMsg, ActionCardSpecMsgParam } from "./actionCardSpec";
import { DISPLAY_LOCALES, DISPLAY_LOCALE_INFO, type DisplayLocale } from "./displayLocales";
import type { ActionCardMessageKey } from "./actionCardMessageKeys";

export type { ActionCardMessageKey } from "./actionCardMessageKeys";

export interface ActionCardMessageEntry {
  /** The web catalog id this copies; null for copy only cards have. */
  source: string | null;
  /** The ICU plural branch of `source` this key is, when the web message is a plural. */
  branch?: string;
  text: { en: string } & { [L in Exclude<DisplayLocale, "en">]?: string };
}

export const ACTION_CARD_MESSAGES = {
  "actionCard.reason": {
    source: "actionCard.reason",
    text: {
      "en": "Reason",
      "es": "Motivo",
      "pt-br": "Motivo",
      "ru": "Причина",
      "ko": "사유",
      "ja": "理由",
      "zh-cn": "原因",
      "zh-tw": "原因",
    },
  },
  "actionCard.verb.createChannel": {
    source: "actionCard.verb.createChannel",
    text: {
      "en": "Create channel",
      "es": "Crear canal",
      "pt-br": "Criar canal",
      "ru": "Создать канал",
      "ko": "채널 만들기",
      "ja": "チャンネルを作成",
      "zh-cn": "创建频道",
      "zh-tw": "建立頻道",
    },
  },
  "actionCard.verb.createAgent": {
    source: "actionCard.verb.createAgent",
    text: {
      "en": "Create agent",
      "es": "Crear agente",
      "pt-br": "Criar agente",
      "ru": "Создать агента",
      "ko": "에이전트 만들기",
      "ja": "エージェントを作成",
      "zh-cn": "创建 Agent",
      "zh-tw": "建立 Agent",
    },
  },
  "actionCard.verb.addMembers": {
    source: "actionCard.verb.addMembers",
    text: {
      "en": "Add members",
      "es": "Agregar miembros",
      "pt-br": "Adicionar membros",
      "ru": "Добавить участников",
      "ko": "멤버 추가",
      "ja": "メンバーを追加",
      "zh-cn": "添加成员",
      "zh-tw": "新增成員",
    },
  },
  "actionCard.verb.approveLogin": {
    source: "actionCard.verb.approveLogin",
    text: {
      "en": "Approve login",
      "es": "Aprobar inicio de sesión",
      "pt-br": "Aprovar login",
      "ru": "Одобрить вход",
      "ko": "로그인 승인",
      "ja": "ログインを承認",
      "zh-cn": "批准登录",
      "zh-tw": "核准登入",
    },
  },
  "actionCard.verb.installApp": {
    source: "actionCard.verb.installApp",
    text: {
      "en": "Install app",
      "es": "Instalar app",
      "pt-br": "Instalar app",
      "ru": "Установить приложение",
      "ko": "앱 설치",
      "ja": "アプリをインストール",
      "zh-cn": "安装应用",
      "zh-tw": "安裝應用程式",
    },
  },
  "actionCard.verb.registerApp": {
    source: "actionCard.verb.registerApp",
    text: {
      "en": "Create Raft app",
      "es": "Crear Raft App",
      "pt-br": "Criar Raft App",
      "ru": "Создать приложение Raft",
      "ko": "Raft 앱 만들기",
      "ja": "Raft アプリを作成",
      "zh-cn": "创建 Raft 应用",
      "zh-tw": "建立 Raft 應用程式",
    },
  },
  "actionCard.verb.recoverOwner": {
    source: "actionCard.verb.recoverOwner",
    text: {
      "en": "Recover owner",
      "es": "Recuperar propietario",
      "pt-br": "Recuperar proprietário",
      "ru": "Восстановить владельца",
      "ko": "소유자 복구",
      "ja": "オーナーを復旧",
      "zh-cn": "恢复所有者",
      "zh-tw": "恢復擁有者",
    },
  },
  "actionCard.verb.submitFeedback": {
    source: "actionCard.verb.submitFeedback",
    text: {
      "en": "Submit feedback",
      "es": "Enviar comentarios",
      "pt-br": "Enviar feedback",
      "ru": "Отправить отзыв",
      "ko": "피드백 보내기",
      "ja": "フィードバックを送信",
      "zh-cn": "提交反馈",
      "zh-tw": "送出意見回饋",
    },
  },
  "actionCard.verb.connectMcp": {
    source: "actionCard.verb.connectMcp",
    text: {
      "en": "Authorize MCP connection",
      "es": "Autorizar conexión MCP",
      "pt-br": "Autorizar conexão MCP",
      "ru": "Авторизовать подключение MCP",
      "ko": "MCP 연결 승인",
      "ja": "MCP 接続を認可",
      "zh-cn": "授权 MCP 连接",
      "zh-tw": "授權 MCP 連線",
    },
  },
  "actionCard.title.createPrivateChannel": {
    source: "actionCard.title.createPrivateChannel",
    text: {
      "en": "Create private channel #{name}",
      "es": "Crear canal privado #{name}",
      "pt-br": "Criar canal privado #{name}",
      "ru": "Создать закрытый канал #{name}",
      "ko": "비공개 채널 #{name} 만들기",
      "ja": "非公開チャンネル #{name} を作成",
      "zh-cn": "创建私密频道 #{name}",
      "zh-tw": "建立私人頻道 #{name}",
    },
  },
  "actionCard.title.createPublicChannel": {
    source: "actionCard.title.createPublicChannel",
    text: {
      "en": "Create public channel #{name}",
      "es": "Crear canal público #{name}",
      "pt-br": "Criar canal público #{name}",
      "ru": "Создать публичный канал #{name}",
      "ko": "공개 채널 #{name} 만들기",
      "ja": "公開チャンネル #{name} を作成",
      "zh-cn": "创建公开频道 #{name}",
      "zh-tw": "建立公開頻道 #{name}",
    },
  },
  "actionCard.title.createAgent": {
    source: "actionCard.title.createAgent",
    text: {
      "en": "Create agent {name}",
      "es": "Crear agente {name}",
      "pt-br": "Criar agente {name}",
      "ru": "Создать агента {name}",
      "ko": "에이전트 {name} 만들기",
      "ja": "エージェント {name} を作成",
      "zh-cn": "创建 Agent {name}",
      "zh-tw": "建立 Agent {name}",
    },
  },
  "actionCard.title.addMembers.one": {
    source: "actionCard.title.addMembers",
    branch: "one",
    text: {
      "en": "Add {count} member to {target}",
      "es": "Agregar {count} miembro a {target}",
      "pt-br": "Adicionar {count} membro a {target}",
      "ru": "Добавить {count} участника в {target}",
    },
  },
  "actionCard.title.addMembers.other": {
    source: "actionCard.title.addMembers",
    branch: "other",
    text: {
      "en": "Add {count} members to {target}",
      "es": "Agregar {count} miembros a {target}",
      "pt-br": "Adicionar {count} membros a {target}",
      "ru": "Добавить {count} участников в {target}",
      "ko": "{target}에 멤버 {count}명 추가",
      "ja": "{target} にメンバー {count} 人を追加",
      "zh-cn": "向 {target} 添加 {count} 位成员",
      "zh-tw": "新增 {count} 位成員至 {target}",
    },
  },
  "actionCard.title.approveLogin": {
    source: "actionCard.title.approveLogin",
    text: {
      "en": "Approve {client} for {agent}",
      "es": "Aprobar {client} para {agent}",
      "pt-br": "Aprovar {client} para {agent}",
      "ru": "Одобрить {client} для агента {agent}",
      "ko": "{agent}의 {client} 로그인 승인",
      "ja": "{agent} の {client} を承認",
      "zh-cn": "批准 {client} 用于 {agent}",
      "zh-tw": "核准 {agent} 登入 {client}",
    },
  },
  "actionCard.title.installApp": {
    source: "actionCard.title.installApp",
    text: {
      "en": "Install {client} for {agent}",
      "es": "Instalar {client} para {agent}",
      "pt-br": "Instalar {client} para {agent}",
      "ru": "Установить {client} для агента {agent}",
      "ko": "{agent}용 {client} 설치",
      "ja": "{agent} 用に {client} をインストール",
      "zh-cn": "为 {agent} 安装 {client}",
      "zh-tw": "為 {agent} 安裝 {client}",
    },
  },
  "actionCard.title.registerApp": {
    source: "actionCard.title.registerApp",
    text: {
      "en": "Create Raft app {name}",
      "es": "Crear Raft App {name}",
      "pt-br": "Criar Raft App {name}",
      "ru": "Создать приложение Raft {name}",
      "ko": "Raft 앱 {name} 만들기",
      "ja": "Raft アプリ {name} を作成",
      "zh-cn": "创建 Raft 应用 {name}",
      "zh-tw": "建立 Raft 應用程式 {name}",
    },
  },
  "actionCard.title.updateApp": {
    source: "actionCard.title.updateApp",
    text: {
      "en": "Update app {clientKey}",
      "es": "Actualizar app {clientKey}",
      "pt-br": "Atualizar app {clientKey}",
      "ru": "Обновить приложение {clientKey}",
      "ko": "앱 {clientKey} 업데이트",
      "ja": "アプリ {clientKey} を更新",
      "zh-cn": "更新应用 {clientKey}",
      "zh-tw": "更新應用程式 {clientKey}",
    },
  },
  "actionCard.title.recoverOwner": {
    source: "actionCard.title.recoverOwner",
    text: {
      "en": "Recover {clientKey} for {agent}",
      "es": "Recuperar {clientKey} para {agent}",
      "pt-br": "Recuperar {clientKey} para {agent}",
      "ru": "Восстановить {clientKey} для агента {agent}",
      "ko": "{clientKey} 소유권을 {agent}에게 복구",
      "ja": "{clientKey} のオーナーを {agent} に復旧",
      "zh-cn": "恢复 {clientKey} 给 {agent}",
      "zh-tw": "將 {clientKey} 的擁有權恢復給 {agent}",
    },
  },
  "actionCard.title.submitFeedback": {
    source: "actionCard.title.submitFeedback",
    text: {
      "en": "Submit feedback",
      "es": "Enviar comentarios",
      "pt-br": "Enviar feedback",
      "ru": "Отправить отзыв",
      "ko": "피드백 보내기",
      "ja": "フィードバックを送信",
      "zh-cn": "提交反馈",
      "zh-tw": "送出意見回饋",
    },
  },
  "actionCard.title.upgradeToPro": {
    source: "actionCard.title.upgradeToPro",
    text: {
      "en": "Upgrade to Pro",
      "es": "Mejorar a Pro",
      "pt-br": "Fazer upgrade para o Pro",
      "ru": "Перейти на Pro",
      "ko": "Pro로 업그레이드",
      "ja": "Pro にアップグレード",
      "zh-cn": "升级到 Pro",
      "zh-tw": "升級到 Pro",
    },
  },
  "actionCard.field.description": {
    source: "actionCard.field.description",
    text: {
      "en": "Description",
      "es": "Descripción",
      "pt-br": "Descrição",
      "ru": "Описание",
      "ko": "설명",
      "ja": "説明",
      "zh-cn": "描述",
      "zh-tw": "說明",
    },
  },
  "actionCard.field.humans": {
    source: "actionCard.field.humans",
    text: {
      "en": "Humans",
      "es": "Personas",
      "pt-br": "Pessoas",
      "ru": "Люди",
      "ko": "사람",
      "ja": "人間",
      "zh-cn": "人类",
      "zh-tw": "真人",
    },
  },
  "actionCard.field.agents": {
    source: "actionCard.field.agents",
    text: {
      "en": "Agents",
      "es": "Agentes",
      "pt-br": "Agentes",
      "ru": "Агенты",
      "ko": "에이전트",
      "ja": "エージェント",
      "zh-cn": "Agent",
      "zh-tw": "Agent",
    },
  },
  "actionCard.field.channel": {
    source: "actionCard.field.channel",
    text: {
      "en": "Channel",
      "es": "Canal",
      "pt-br": "Canal",
      "ru": "Канал",
      "ko": "채널",
      "ja": "チャンネル",
      "zh-cn": "频道",
      "zh-tw": "頻道",
    },
  },
  "actionCard.field.service": {
    source: "actionCard.field.service",
    text: {
      "en": "Service",
      "es": "Servicio",
      "pt-br": "Serviço",
      "ru": "Сервис",
      "ko": "서비스",
      "ja": "サービス",
      "zh-cn": "服务",
      "zh-tw": "服務",
    },
  },
  "actionCard.field.agent": {
    source: "actionCard.field.agent",
    text: {
      "en": "Agent",
      "es": "Agente",
      "pt-br": "Agente",
      "ru": "Агент",
      "ko": "에이전트",
      "ja": "エージェント",
      "zh-cn": "Agent",
      "zh-tw": "Agent",
    },
  },
  "actionCard.field.clientKey": {
    source: "actionCard.field.clientKey",
    text: {
      "en": "Client key",
      "es": "Clave de cliente",
      "pt-br": "Chave do cliente",
      "ru": "Ключ клиента",
      "ko": "클라이언트 키",
      "ja": "クライアントキー",
      "zh-cn": "客户端标识",
      "zh-tw": "應用程式識別碼",
    },
  },
  "actionCard.field.redirectUrl": {
    source: "actionCard.field.redirectUrl",
    text: {
      "en": "Redirect URL",
      "es": "URL de redirección",
      "pt-br": "URL de redirecionamento",
      "ru": "URL перенаправления",
      "ko": "리디렉션 URL",
      "ja": "リダイレクト URL",
      "zh-cn": "回调地址",
      "zh-tw": "重新導向 URL",
    },
  },
  "actionCard.field.appUrl": {
    source: "actionCard.field.appUrl",
    text: {
      "en": "App URL",
      "es": "URL de la app",
      "pt-br": "URL do app",
      "ru": "URL приложения",
      "ko": "앱 URL",
      "ja": "アプリ URL",
      "zh-cn": "应用地址",
      "zh-tw": "應用程式 URL",
    },
  },
  "actionCard.field.agentManifest": {
    source: "actionCard.field.agentManifest",
    text: {
      "en": "Agent manifest",
      "es": "Manifiesto del agente",
      "pt-br": "Manifesto do agente",
      "ru": "Манифест агента",
      "ko": "에이전트 매니페스트",
      "ja": "エージェントマニフェスト",
      "zh-cn": "Agent manifest",
      "zh-tw": "Agent manifest",
    },
  },
  "actionCard.field.name": {
    source: "actionCard.field.name",
    text: {
      "en": "Name",
      "es": "Nombre",
      "pt-br": "Nome",
      "ru": "Название",
      "ko": "이름",
      "ja": "名前",
      "zh-cn": "名称",
      "zh-tw": "名稱",
    },
  },
  "actionCard.field.recoveryOwner": {
    source: "actionCard.field.recoveryOwner",
    text: {
      "en": "Recovery owner",
      "es": "Nuevo propietario",
      "pt-br": "Proprietário após a recuperação",
      "ru": "Новый владелец",
      "ko": "복구 후 소유자",
      "ja": "復旧後のオーナー",
      "zh-cn": "恢复后的所有者",
      "zh-tw": "恢復後的擁有者",
    },
  },
  "actionCard.field.requiredComputer": {
    source: "actionCard.field.requiredComputer",
    text: {
      "en": "Required computer",
      "es": "Computadora requerida",
      "pt-br": "Computador obrigatório",
      "ru": "Требуемый компьютер",
      "ko": "지정 컴퓨터",
      "ja": "指定のコンピューター",
      "zh-cn": "指定的计算机",
      "zh-tw": "指定電腦",
    },
  },
  "actionCard.field.suggestedComputer": {
    source: "actionCard.field.suggestedComputer",
    text: {
      "en": "Suggested computer",
      "es": "Computadora sugerida",
      "pt-br": "Computador sugerido",
      "ru": "Рекомендуемый компьютер",
      "ko": "추천 컴퓨터",
      "ja": "推奨のコンピューター",
      "zh-cn": "建议的计算机",
      "zh-tw": "建議的電腦",
    },
  },
  "actionCard.field.suggestedRuntime": {
    source: "actionCard.field.suggestedRuntime",
    text: {
      "en": "Suggested runtime",
      "es": "Runtime sugerido",
      "pt-br": "Runtime sugerido",
      "ru": "Рекомендуемая среда выполнения",
      "ko": "추천 런타임",
      "ja": "推奨のランタイム",
      "zh-cn": "建议的运行时",
      "zh-tw": "建議的執行環境",
    },
  },
  "actionCard.field.hosting": {
    source: "actionCard.field.hosting",
    text: {
      "en": "Runs on",
      "es": "Se ejecuta en",
      "pt-br": "Local de execução",
      "ru": "Где работает",
      "ko": "실행 위치",
      "ja": "実行場所",
      "zh-cn": "运行位置",
      "zh-tw": "執行位置",
    },
  },
  "actionCard.field.feedbackType": {
    source: "actionCard.field.feedbackType",
    text: {
      "en": "Type",
      "es": "Tipo",
      "pt-br": "Tipo",
      "ru": "Тип",
      "ko": "유형",
      "ja": "種類",
      "zh-cn": "类型",
      "zh-tw": "類型",
    },
  },
  "actionCard.field.feedback": {
    source: "actionCard.field.feedback",
    text: {
      "en": "Feedback",
      "es": "Comentarios",
      "pt-br": "Feedback",
      "ru": "Отзыв",
      "ko": "피드백",
      "ja": "フィードバック",
      "zh-cn": "反馈",
      "zh-tw": "意見回饋",
    },
  },
  "actionCard.feedbackType.idea": {
    source: "actionCard.feedbackType.idea",
    text: {
      "en": "Idea",
      "es": "Idea",
      "pt-br": "Ideia",
      "ru": "Идея",
      "ko": "아이디어",
      "ja": "アイデア",
      "zh-cn": "想法",
      "zh-tw": "想法",
    },
  },
  "actionCard.feedbackType.problem": {
    source: "actionCard.feedbackType.problem",
    text: {
      "en": "Problem",
      "es": "Problema",
      "pt-br": "Problema",
      "ru": "Проблема",
      "ko": "문제",
      "ja": "問題",
      "zh-cn": "问题",
      "zh-tw": "問題",
    },
  },
  "actionCard.feedback.dialogTitle": {
    source: "actionCard.feedback.dialogTitle",
    text: {
      "en": "Submit feedback",
      "es": "Enviar comentarios",
      "pt-br": "Enviar feedback",
      "ru": "Отправить отзыв",
      "ko": "피드백 보내기",
      "ja": "フィードバックを送信",
      "zh-cn": "提交反馈",
      "zh-tw": "送出意見回饋",
    },
  },
  "actionCard.feedback.submit": {
    source: "actionCard.feedback.submit",
    text: {
      "en": "Submit",
      "es": "Enviar",
      "pt-br": "Enviar",
      "ru": "Отправить",
      "ko": "제출",
      "ja": "送信",
      "zh-cn": "提交",
      "zh-tw": "送出",
    },
  },
  "actionCard.hosted": {
    source: "actionCard.hosted",
    text: {
      "en": "Cloud agent",
      "es": "Agente en la nube",
      "pt-br": "Agente na nuvem",
      "ru": "Облачный агент",
      "ko": "클라우드 에이전트",
      "ja": "クラウドエージェント",
      "zh-cn": "云端 Agent",
      "zh-tw": "雲端 Agent",
    },
  },
  "actionCard.hostedOnModel": {
    source: "actionCard.hostedOnModel",
    text: {
      "en": "Cloud agent, model {model}",
      "es": "Agente en la nube, modelo {model}",
      "pt-br": "Agente na nuvem, modelo {model}",
      "ru": "Облачный агент, модель {model}",
      "ko": "클라우드 에이전트, 모델 {model}",
      "ja": "クラウドエージェント（モデル：{model}）",
      "zh-cn": "云端 Agent，模型 {model}",
      "zh-tw": "雲端 Agent，模型：{model}",
    },
  },
  "actionCard.installMarketplaceOwnerOnly": {
    source: "actionCard.installMarketplaceOwnerOnly",
    text: {
      "en": "Only a Server owner or admin can install this Marketplace app. The Agent cannot install it automatically.",
      "es": "Solo un propietario o administrador del servidor puede instalar esta app del Marketplace. El agente no puede instalarla automáticamente.",
      "pt-br": "Somente proprietários ou administradores do servidor podem instalar este app do Marketplace. O agente não pode instalá-lo automaticamente.",
      "ru": "Установить это приложение из Marketplace может только владелец или администратор сервера. Агент не может установить его автоматически.",
      "ko": "서버 소유자나 관리자만 이 마켓플레이스 앱을 설치할 수 있어요. 에이전트가 자동으로 설치할 수는 없어요.",
      "ja": "このマーケットプレイスアプリをインストールできるのは、サーバーのオーナーまたは管理者のみです。エージェントが自動でインストールすることはできません。",
      "zh-cn": "只有服务器所有者或管理员能安装这个市场应用；Agent 不会自动安装。",
      "zh-tw": "只有伺服器擁有者或管理員能安裝這個市集應用程式；Agent 無法自動安裝。",
    },
  },
  "actionCard.noDescription": {
    source: "actionCard.noDescription",
    text: {
      "en": "No description",
      "es": "Sin descripción",
      "pt-br": "Sem descrição",
      "ru": "Нет описания",
      "ko": "설명 없음",
      "ja": "説明はありません",
      "zh-cn": "没有描述",
      "zh-tw": "沒有說明",
    },
  },
  "actionCard.autoGeneratedOnCommit": {
    source: "actionCard.autoGeneratedOnCommit",
    text: {
      "en": "Auto-generated on commit",
      "es": "Se genera automáticamente al confirmar",
      "pt-br": "Gerado automaticamente na execução",
      "ru": "Генерируется автоматически при подтверждении",
      "ko": "실행 시 자동 생성",
      "ja": "確定時に自動生成",
      "zh-cn": "提交时自动生成",
      "zh-tw": "提交時自動產生",
    },
  },
  "actionCard.registerOwnerNote": {
    source: "actionCard.registerOwnerNote",
    text: {
      "en": "The requesting agent becomes this app's owner and can rotate, update, or transfer it after commit.",
      "es": "El agente que hace la solicitud pasa a ser el propietario de esta app y, después de confirmarla, puede rotar sus credenciales, actualizarla o transferirla.",
      "pt-br": "O agente solicitante se torna o proprietário deste app e, após a execução, pode rotacionar as credenciais dele, atualizá-lo ou transferi-lo.",
      "ru": "Запросивший агент станет владельцем этого приложения и после подтверждения сможет перевыпускать его учётные данные, обновлять или передавать его.",
      "ko": "요청한 에이전트가 이 앱의 소유자가 되며, 실행 후 시크릿 교체, 업데이트, 소유권 이전을 할 수 있어요.",
      "ja": "リクエスト元のエージェントがこのアプリのオーナーになり、確定後にローテーション、更新、移譲を行えます。",
      "zh-cn": "发起请求的 Agent 将成为该应用的所有者，提交后可以轮换、更新或转移。",
      "zh-tw": "發出要求的 Agent 會成為此應用程式的擁有者，提交後可以輪替、更新或轉移。",
    },
  },
  "actionCard.unsafeDemoUrlOverride": {
    source: "actionCard.unsafeDemoUrlOverride",
    text: {
      "en": "Unsafe demo URL override requested.",
      "es": "Se solicitó reemplazar la URL de demostración de forma no segura.",
      "pt-br": "Substituição insegura da URL de demonstração solicitada.",
      "ru": "Запрошена небезопасная замена демо-URL.",
      "ko": "안전하지 않은 데모 URL 재정의가 요청됐어요.",
      "ja": "安全でないデモ URL による上書きがリクエストされています。",
      "zh-cn": "请求了不安全的演示 URL 覆盖。",
      "zh-tw": "此要求包含不安全的示範 URL 覆寫。",
    },
  },
  "actionCard.adminRecoveryOnly": {
    source: "actionCard.adminRecoveryOnly",
    text: {
      "en": "Admin recovery only. Execution is rejected while the app has an active owner.",
      "es": "Solo para recuperación por parte de administradores. La ejecución se rechaza mientras la app tenga un propietario activo.",
      "pt-br": "Somente recuperação por administrador. A execução é recusada enquanto o app tiver um proprietário ativo.",
      "ru": "Только для восстановления администратором. Выполнение отклоняется, пока у приложения есть активный владелец.",
      "ko": "관리자 복구 전용이에요. 앱에 활성 소유자가 있으면 실행이 거부돼요.",
      "ja": "管理者による復旧専用です。アプリに有効なオーナーがいる間は、実行が拒否されます。",
      "zh-cn": "仅限管理员恢复。当应用仍有活跃所有者时，执行会被拒绝。",
      "zh-tw": "僅限管理員恢復。應用程式仍有現任擁有者時，會拒絕執行。",
    },
  },
  "actionCard.permissions": {
    source: "actionCard.permissions",
    text: {
      "en": "Permissions ({count})",
      "es": "Permisos ({count})",
      "pt-br": "Permissões ({count})",
      "ru": "Разрешения ({count})",
      "ko": "권한 ({count})",
      "ja": "権限（{count}）",
      "zh-cn": "权限（{count}）",
      "zh-tw": "權限（{count}）",
    },
  },
  "actionCard.installDialog.unbound": {
    source: "actionCard.installDialog.unbound",
    text: {
      "en": "This request was prepared before Raft recorded the app's permissions on it, so it can't be installed from here. Ask {agent} to prepare a fresh one.",
      "es": "Esta solicitud se preparó antes de que Raft registrara en ella los permisos de la app, así que no se puede instalar desde aquí. Pide a {agent} que prepare una nueva.",
      "pt-br": "Esta solicitação foi preparada antes de o Raft registrar nela as permissões do app, então não é possível instalá-lo por aqui. Peça a {agent} que prepare uma nova.",
      "ru": "Этот запрос подготовлен до того, как Raft начал сохранять в запросах разрешения приложений, поэтому установить его отсюда нельзя. Попросите агента {agent} подготовить новый запрос.",
      "ko": "이 요청은 Raft가 앱 권한을 기록하기 전에 준비된 것이라 여기서 설치할 수 없어요. {agent}에게 새 요청을 준비해 달라고 해 주세요.",
      "ja": "このリクエストは Raft がアプリの権限を記録する前に作成されたため、ここからはインストールできません。{agent} にリクエストを作り直すよう依頼してください。",
      "zh-cn": "这个请求是在 Raft 记录应用权限之前准备的，无法在这里安装。请让 {agent} 重新准备一个。",
      "zh-tw": "這個要求是在 Raft 記錄應用程式權限之前準備的，因此無法從這裡安裝。請讓 {agent} 重新準備一個。",
    },
  },
  "actionCard.result.marketplaceInstalled": {
    source: "actionCard.result.marketplaceInstalled",
    text: {
      "en": "{client} installed on this Server",
      "es": "{client} se instaló en este servidor",
      "pt-br": "{client} instalado neste servidor",
      "ru": "Приложение {client} установлено на этом сервере",
      "ko": "이 서버에 {client} 설치됨",
      "ja": "{client} をこのサーバーにインストールしました",
      "zh-cn": "已在此服务器安装 {client}",
      "zh-tw": "已在此伺服器安裝 {client}",
    },
  },
  // Card-only copy translated here (no web id): a done member card whose list
  // the person changed in the dialog (the list shows who was really added).
  "actionCard.result.changedBeforeAdding": {
    source: null,
    text: {
      "en": "Changed before adding",
      "es": "Modificado antes de agregar",
      "pt-br": "Alterado antes de adicionar",
      "ru": "Изменено перед добавлением",
      "ko": "추가하기 전에 변경됨",
      "ja": "追加前に変更済み",
      "zh-cn": "添加前已修改",
      "zh-tw": "新增前已修改",
    },
  },
  "actionCard.result.integrationLogin": {
    source: "actionCard.result.integrationLogin",
    text: {
      "en": "{client} approved for {agent}",
      "es": "Se aprobó {client} para {agent}",
      "pt-br": "{client} aprovado para {agent}",
      "ru": "Приложение {client} одобрено для агента {agent}",
      "ko": "{agent}의 {client} 로그인 승인됨",
      "ja": "{agent} の {client} を承認しました",
      "zh-cn": "已批准 {client} 用于 {agent}",
      "zh-tw": "已核准 {agent} 登入 {client}",
    },
  },
  "actionCard.result.appRegistered": {
    source: "actionCard.result.appRegistered",
    text: {
      "en": "{client} created ({clientKey})",
      "es": "Se creó {client} ({clientKey})",
      "pt-br": "{client} criado ({clientKey})",
      "ru": "Приложение {client} создано ({clientKey})",
      "ko": "{client} 생성됨 ({clientKey})",
      "ja": "{client} を作成しました（{clientKey}）",
      "zh-cn": "{client} 已创建（{clientKey}）",
      "zh-tw": "{client} 已建立（{clientKey}）",
    },
  },
  "actionCard.result.appUpdated": {
    source: "actionCard.result.appUpdated",
    text: {
      "en": "{client} updated ({clientKey})",
      "es": "Se actualizó {client} ({clientKey})",
      "pt-br": "{client} atualizado ({clientKey})",
      "ru": "Приложение {client} обновлено ({clientKey})",
      "ko": "{client} 업데이트됨 ({clientKey})",
      "ja": "{client} を更新しました（{clientKey}）",
      "zh-cn": "{client} 已更新（{clientKey}）",
      "zh-tw": "{client} 已更新（{clientKey}）",
    },
  },
  "actionCard.result.ownerRecovered": {
    source: "actionCard.result.ownerRecovered",
    text: {
      "en": "{client} ownership recovered to {owner}",
      "es": "Se recuperó la propiedad de {client} y se asignó a {owner}",
      "pt-br": "Propriedade de {client} recuperada para {owner}",
      "ru": "Владение приложением {client} восстановлено, новый владелец — {owner}",
      "ko": "{client} 소유권이 {owner}에게 복구됨",
      "ja": "{client} のオーナー権限を {owner} に復旧しました",
      "zh-cn": "{client} 的所有权已恢复给 {owner}",
      "zh-tw": "{client} 的擁有權已恢復給 {owner}",
    },
  },
  "actionCard.result.feedbackSubmitted": {
    source: "actionCard.result.feedbackSubmitted",
    text: {
      "en": "View in Settings",
      "es": "Ver en Configuración",
      "pt-br": "Ver em Configurações",
      "ru": "Посмотреть в настройках",
      "ko": "설정에서 보기",
      "ja": "「設定」で確認",
      "zh-cn": "在设置中查看",
      "zh-tw": "在「設定」中檢視",
    },
  },
  "actionCard.appSetup.urlLabel": {
    source: "appSetup.urlLabel",
    text: {
      "en": "Setup page URL",
      "es": "URL de la página de configuración",
      "pt-br": "URL da página de configuração",
      "ru": "URL страницы настройки",
      "ko": "설정 페이지 URL",
      "ja": "セットアップページの URL",
      "zh-cn": "配置页面地址",
      "zh-tw": "設定頁面網址",
    },
  },
  "actionCard.appSetup.descriptionLabel": {
    source: "appSetup.descriptionLabel",
    text: {
      "en": "Configuration instructions",
      "es": "Instrucciones de configuración",
      "pt-br": "Instruções de configuração",
      "ru": "Инструкции по настройке",
      "ko": "설정 안내",
      "ja": "設定手順",
      "zh-cn": "配置说明",
      "zh-tw": "設定說明",
    },
  },
  "actionCard.appSetup.requiredAfterInstall": {
    source: "appSetup.requiredAfterInstall",
    text: {
      "en": "Setup required",
      "es": "Requiere configuración",
      "pt-br": "Configuração necessária",
      "ru": "Нужна настройка",
      "ko": "설정 필요",
      "ja": "設定が必要",
      "zh-cn": "需要配置",
      "zh-tw": "需要設定",
    },
  },
  "actionCard.billing.upgradeToPro": {
    source: "billing.upgradeToPro",
    text: {
      "en": "Upgrade to Pro",
      "es": "Mejorar a Pro",
      "pt-br": "Fazer upgrade para o Pro",
      "ru": "Перейти на Pro",
      "ko": "Pro로 업그레이드",
      "ja": "Pro にアップグレード",
      "zh-cn": "升级到 Pro",
      "zh-tw": "升級到 Pro",
    },
  },
  "actionCard.upgradeDialog.history.hint": {
    source: "upgradeDialog.history.hint",
    text: {
      "en": "On Free, you and your agents can only read the last {days} days of messages, while on Pro all of {server}'s history can be read and searched.",
      "es": "En el plan Free, tú y tus agentes solo pueden leer los mensajes de los últimos {days} días, mientras que con Pro se puede leer y buscar en todo el historial de {server}.",
      "pt-br": "No plano gratuito, você e seus agentes só conseguem ler as mensagens dos últimos {days} dias, enquanto no Pro todo o histórico de {server} pode ser lido e pesquisado.",
      "ru": "На тарифе Free вы и ваши агенты можете читать сообщения только за последние {days} дн., а на Pro вся история сервера {server} доступна для чтения и поиска.",
      "ko": "무료 요금제에서는 나와 내 에이전트 모두 최근 {days}일 동안의 메시지만 읽을 수 있고, Pro에서는 {server} 서버의 모든 기록을 보고 검색할 수 있어요.",
      "ja": "無料プランでは、あなたもエージェントも直近 {days} 日分のメッセージしか読めませんが、Pro なら {server} のすべての履歴を閲覧・検索できます。",
      "zh-cn": "免费版下你和你的 Agent 只能读到最近 {days} 天的消息，升级到 Pro 就能查看和搜索 {server} 的全部历史。",
      "zh-tw": "免費版中你和你的 Agent 只能讀到最近 {days} 天的訊息，升級到 Pro 就能查看和搜尋 {server} 的所有歷史記錄。",
    },
  },
  "actionCard.upgradeDialog.uploadQuota.hint": {
    source: "upgradeDialog.uploadQuota.hint",
    text: {
      "en": "Free uploads up to {monthly} a month. Pro has no monthly limit.",
      "es": "El plan Free permite subir hasta {monthly} al mes. Pro no tiene límite mensual.",
      "pt-br": "O plano gratuito permite enviar até {monthly} por mês. O Pro não tem limite mensal.",
      "ru": "На тарифе Free можно загружать до {monthly} в месяц. На Pro месячного лимита нет.",
      "ko": "무료 요금제는 매달 {monthly}까지 업로드할 수 있어요. Pro는 월 한도가 없어요.",
      "ja": "無料プランでアップロードできるのは月 {monthly} までです。Pro には月間の上限がありません。",
      "zh-cn": "免费版每月可上传 {monthly}。升级到 Pro，没有每月上限。",
      "zh-tw": "免費版每月最多可上傳 {monthly}。Pro 沒有每月上限。",
    },
  },
  "actionCard.upgradeDialog.fileSize.hint": {
    source: "upgradeDialog.fileSize.hint",
    text: {
      "en": "Free uploads files up to {single} each. On Pro, a file can be up to {proSingle}.",
      "es": "El plan Free permite subir archivos de hasta {single} cada uno. Con Pro, cada archivo puede pesar hasta {proSingle}.",
      "pt-br": "No plano gratuito, cada arquivo pode ter até {single}. No Pro, até {proSingle}.",
      "ru": "На тарифе Free размер одного файла — до {single}. На Pro — до {proSingle}.",
      "ko": "무료 요금제에서는 파일당 최대 {single}까지 업로드할 수 있어요. Pro에서는 파일당 최대 {proSingle}까지 가능해요.",
      "ja": "無料プランでアップロードできるファイルは 1 つあたり {single} までです。Pro なら 1 ファイル最大 {proSingle} までアップロードできます。",
      "zh-cn": "免费版单个文件最大 {single}。升级到 Pro，单个文件可以到 {proSingle}。",
      "zh-tw": "免費版的單一檔案上限為 {single}。升級到 Pro 後，單一檔案最大可達 {proSingle}。",
    },
  },
  "actionCard.upgradeDialog.externalLimit.hint": {
    source: "upgradeDialog.externalLimit.hint",
    text: {
      "en": "Free includes 1 external channel, and {server} already has one. On Pro, {server} can share as many as it needs.",
      "es": "El plan Free incluye 1 canal externo, y {server} ya tiene uno. Con Pro, {server} puede compartir todos los que necesite.",
      "pt-br": "O plano gratuito inclui 1 canal externo, e {server} já tem um. No Pro, {server} pode compartilhar quantos precisar.",
      "ru": "Тариф Free включает 1 внешний канал, и у сервера {server} он уже есть. На Pro сервер {server} может открыть для людей извне столько каналов, сколько нужно.",
      "ko": "무료 요금제에는 외부 채널이 1개 포함되는데, {server} 서버는 이미 1개를 쓰고 있어요. Pro에서는 {server} 서버가 필요한 만큼 채널을 공유할 수 있어요.",
      "ja": "無料プランの外部チャンネルは 1 つまでで、{server} はすでに 1 つ使っています。Pro なら、{server} は必要なだけチャンネルを共有できます。",
      "zh-cn": "免费版包含 1 个外部频道，{server} 已经有一个了。升级到 Pro 后，{server} 需要多少就能共享多少。",
      "zh-tw": "免費版包含 1 個外部頻道，{server} 已經有一個了。升級到 Pro 後，{server} 需要多少就能共享多少。",
    },
  },
  "actionCard.upgradeDialog.externalFrozen.hint": {
    source: "upgradeDialog.externalFrozen.hint",
    text: {
      "en": "Free allows 1 external channel. Upgrade to post in all of them again.",
      "es": "El plan Free permite 1 canal externo. Mejora el plan para volver a publicar en todos ellos.",
      "pt-br": "O plano gratuito permite 1 canal externo. Faça upgrade para voltar a publicar em todos eles.",
      "ru": "На тарифе Free может быть только 1 внешний канал. Повысьте тариф, чтобы снова писать во всех внешних каналах.",
      "ko": "무료 요금제에서는 외부 채널을 1개만 쓸 수 있어요. 업그레이드하면 모든 외부 채널에서 다시 글을 쓸 수 있어요.",
      "ja": "無料プランの外部チャンネルは 1 つまでです。アップグレードすると、すべての外部チャンネルに再び投稿できます。",
      "zh-cn": "免费版只能有 1 个外部频道。升级后即可在所有外部频道中恢复发言。",
      "zh-tw": "免費版只能有 1 個外部頻道。升級後即可在所有外部頻道中恢復發言。",
    },
  },
  "actionCard.upgradeDialog.migration.hint": {
    source: "upgradeDialog.migration.hint",
    text: {
      "en": "Moving an agent to another computer is a Pro feature.",
      "es": "Mover un agente a otra computadora es una función de Pro.",
      "pt-br": "Mover um agente para outro computador é um recurso do Pro.",
      "ru": "Перенос агента на другой компьютер — функция тарифа Pro.",
      "ko": "에이전트를 다른 컴퓨터로 옮기는 건 Pro 기능이에요.",
      "ja": "エージェントを別のコンピューターに移動するのは Pro の機能です。",
      "zh-cn": "把 Agent 迁移到另一台计算机是 Pro 功能。",
      "zh-tw": "將 Agent 遷移到另一台電腦是 Pro 功能。",
    },
  },
  "actionCard.channel.edit.returnToChannel": {
    source: "channel.edit.returnToChannel",
    text: {
      "en": "Open channel",
      "es": "Abrir canal",
      "pt-br": "Abrir canal",
      "ru": "Открыть канал",
      "ko": "채널 열기",
      "ja": "チャンネルを開く",
      "zh-cn": "打开频道",
      "zh-tw": "開啟頻道",
    },
  },
  // Card-only copy translated here (no web id yet): the executed agent:create
  // card's button to the agent it made, worded as Open channel above.
  "actionCard.result.openAgent": {
    source: null,
    text: {
      "en": "Open agent",
      "es": "Abrir agente",
      "pt-br": "Abrir agente",
      "ru": "Открыть агента",
      "ko": "에이전트 열기",
      "ja": "エージェントを開く",
      "zh-cn": "打开 Agent",
      "zh-tw": "開啟 Agent",
    },
  },
  // Card-only copy (no web id yet): English until it is translated.
  "actionCard.updateAppUnavailable": {
    source: null,
    text: {
      "en": "Connected App updates from a card are no longer available. Use the current Connected Apps management command instead.",
      "es": "Ya no se pueden actualizar aplicaciones conectadas desde una tarjeta. Usa el comando actual de administración de aplicaciones conectadas.",
      "pt-br": "Não é mais possível atualizar apps conectados por um cartão. Use o comando atual de gerenciamento de apps conectados.",
      "ru": "Обновлять подключённые приложения из карточки больше нельзя. Используйте текущую команду управления подключёнными приложениями.",
      "ko": "카드에서 연결된 앱을 업데이트하는 기능은 더 이상 사용할 수 없어요. 대신 현재의 연결된 앱 관리 명령을 사용하세요.",
      "ja": "カードから連携アプリを更新する機能は利用できなくなりました。現在の連携アプリ管理コマンドを使ってください。",
      "zh-cn": "已不再支持通过卡片更新已连接应用。请改用当前的已连接应用管理命令。",
      "zh-tw": "已不再支援透過卡片更新已連結的應用程式。請改用目前的已連結應用程式管理指令。",
    },
  },
  // A connect card's title when the builder has the App's name (the card's row
  // holds ids only): the Agent as a reference, which a client shows by display
  // name, so no @ in the copy. Without the App's name the title is
  // actionCard.verb.connectMcp.
  "actionCard.title.connectMcp": {
    source: null,
    text: {
      "en": "Authorize {app} for {agent}",
      "es": "Autorizar {app} para {agent}",
      "pt-br": "Autorizar {app} para {agent}",
      "ru": "Авторизовать {app} для агента {agent}",
      "ko": "{agent}의 {app} 연결 승인",
      "ja": "{agent} の {app} 接続を認可",
      "zh-cn": "为 {agent} 授权 {app}",
      "zh-tw": "為 {agent} 授權 {app}",
    },
  },
  // A connect card's result: the Agent as a reference (a client shows it as a
  // mention), so no @ in the copy. Never the Connection: the result has no name for it.
  "actionCard.result.mcpConnectionGranted": {
    source: null,
    text: {
      "en": "Access granted to {agent}",
      "es": "Acceso concedido a {agent}",
      "pt-br": "Acesso concedido a {agent}",
      "ru": "Доступ предоставлен агенту {agent}",
      "ko": "{agent}에게 액세스 권한 부여됨",
      "ja": "{agent} にアクセスを許可しました",
      "zh-cn": "已授权 {agent} 访问",
      "zh-tw": "已授予 {agent} 存取權",
    },
  },
  // The agent:migrate card (card-only copy, no web id): its title, its button
  // and its result once the migration started. The Agent and the computer are
  // references (a client shows the Agent as a link to its page), so no @ in
  // the copy. English and Simplified Chinese; other locales show English
  // until they are translated.
  "actionCard.title.migrateAgent": {
    source: null,
    text: {
      "en": "Move {agent} to another computer",
      "zh-cn": "把 {agent} 迁移到另一台计算机",
    },
  },
  "actionCard.verb.migrateAgent": {
    source: null,
    text: {
      "en": "Move agent",
      "zh-cn": "迁移 Agent",
    },
  },
  // The agent:migrate card's field for the computer its Agent runs on when the
  // card was prepared, before Suggested computer.
  "actionCard.field.currentComputer": {
    source: null,
    text: {
      "en": "Current computer",
      "zh-cn": "当前的计算机",
    },
  },
  // Under the title when another agent prepared the card (an ops agent asking
  // for an agent's move): who asked, a reference to that agent.
  "actionCard.migrateAgent.requestedBy": {
    source: null,
    text: {
      "en": "Requested by {agent}",
      "zh-cn": "由 {agent} 发起",
    },
  },
  "actionCard.result.migrationStarted": {
    source: null,
    text: {
      "en": "Started moving {agent} to {to}. Follow the progress on {agent}'s page.",
      "zh-cn": "已开始把 {agent} 迁移到 {to}，进度在 {agent} 的 Agent 页面查看。",
    },
  },
  // The channel:invite_external card (card-only copy, no web id; #wg-rbac:#123):
  // its title (by how many addresses it holds; none: connect your own
  // servers; never the addresses themselves, Warden ca4a0ab4), and the line
  // saying the agent's reason stays on the card. The channel is a reference.
  // English only for now; other locales show English until they are translated.
  "actionCard.title.inviteExternal.one": {
    source: null,
    branch: "one",
    text: {
      "en": "Invite {count} person to {channel}",
    },
  },
  "actionCard.title.inviteExternal.other": {
    source: null,
    branch: "other",
    text: {
      "en": "Invite {count} people to {channel}",
    },
  },
  "actionCard.title.connectOwnServers": {
    source: null,
    text: {
      "en": "Connect your servers to {channel}",
    },
  },
  "actionCard.inviteExternal.reasonNotEmailed": {
    source: null,
    text: {
      "en": "Only the addresses go into the email. This reason stays here.",
    },
  },
  // Done: the same words whether the person sent invites, connected servers
  // or found everyone already in; the count is the card's own (anti-probe).
  "actionCard.result.externalInvitesHandled.one": {
    source: null,
    branch: "one",
    text: {
      "en": "Handled · {count} address on the card",
    },
  },
  "actionCard.result.externalInvitesHandled.other": {
    source: null,
    branch: "other",
    text: {
      "en": "Handled · {count} addresses on the card",
    },
  },
  // Card-only copy translated here: what the feedback card's form sends (its
  // values are the type and text; feedbackCardForm.ts and the dialog file the
  // sender's username and the card's server and agent with them, and no
  // contact details). The dialog's own description says less (web
  // actionCard.feedback.dialogDescription).
  "actionCard.feedback.form.description": {
    source: null,
    text: {
      "en": "It will be sent to the Raft team as your feedback, with your username and the server and agent it came from. You can follow it in Settings.",
      "es": "Se enviará al equipo de Raft como comentarios tuyos, con tu nombre de usuario y el servidor y el agente de los que proviene. Puedes darles seguimiento en Configuración.",
      "pt-br": "Ele será enviado para a equipe do Raft como seu feedback, com seu nome de usuário e o servidor e o agente de onde veio. Você pode acompanhá-lo em Configurações.",
      "ru": "Отзыв будет отправлен команде Raft от вашего имени вместе с вашим именем пользователя, сервером и агентом, от которого он пришёл. Следить за ним можно в настройках.",
      "ko": "내 피드백으로 Raft 팀에 전달되며, 내 사용자 이름과 이 피드백이 나온 서버와 에이전트도 함께 전달돼요. 설정에서 진행 상황을 확인할 수 있어요.",
      "ja": "あなたのフィードバックとして Raft チームに送信されます。ユーザー名と、送信元のサーバーとエージェントも一緒に送られます。対応状況は「設定」で確認できます。",
      "zh-cn": "将作为你的反馈发送给 Raft 团队，并附上你的用户名，以及它来自的服务器和 Agent。可在设置中查看后续。",
      "zh-tw": "這會作為你的意見回饋傳送給 Raft 團隊，並附上你的使用者名稱，以及它來自的伺服器和 Agent。可在「設定」追蹤後續處理。",
    },
  },
  // The result line of feedback cards done before S0.3, kept for them: a card
  // keeps the spec it was stored with, and a client may look its key up.
  // Since S0.3 the result is actionCard.result.feedbackSentToRaft and a
  // "View in Settings" button (actionCard.result.feedbackSubmitted).
  "actionCard.result.feedbackSent": {
    source: null,
    text: {
      "en": "Sent to the Raft team. You can follow it in Settings.",
      "es": "Se envió al equipo de Raft. Puedes darle seguimiento en Configuración.",
      "pt-br": "Enviado para a equipe do Raft. Você pode acompanhá-lo em Configurações.",
      "ru": "Отправлено команде Raft. Следить за отзывом можно в настройках.",
      "ko": "Raft 팀에 전달됐어요. 설정에서 진행 상황을 확인할 수 있어요.",
      "ja": "Raft チームに送信しました。対応状況は「設定」で確認できます。",
      "zh-cn": "已发给 Raft 团队，可在设置中查看后续。",
      "zh-tw": "已傳送給 Raft 團隊，可在「設定」追蹤後續處理。",
    },
  },
  // A done feedback card's result line (S0.3, Kirby): where it went, for
  // every viewer. Where to follow it is the "View in Settings" button beside
  // it, shown only to the sender, who alone can open the ticket. The first
  // sentence of each locale's actionCard.result.feedbackSent. The web's typed
  // card says it too, to anyone it shows no ticket link.
  "actionCard.result.feedbackSentToRaft": {
    source: "actionCard.result.feedbackSentToRaft",
    text: {
      "en": "Sent to the Raft team.",
      "es": "Se envió al equipo de Raft.",
      "pt-br": "Enviado para a equipe do Raft.",
      "ru": "Отправлено команде Raft.",
      "ko": "Raft 팀에 전달됐어요.",
      "ja": "Raft チームに送信しました。",
      "zh-cn": "已发给 Raft 团队。",
      "zh-tw": "已傳送給 Raft 團隊。",
    },
  },
  // A person's seat request (seats:add, task #10): the web card's copy, in
  // every display locale.
  "actionCard.title.addSeats.one": {
    source: "actionCard.title.addSeats",
    branch: "one",
    text: {
      "en": "Add {count} seat",
      "es": "Agregar {count} puesto",
      "pt-br": "Adicionar {count} licença",
      "ru": "Добавить {count} место",
      "zh-cn": "加 {count} 个席位",
      "zh-tw": "增加 {count} 個席位",
    },
  },
  "actionCard.title.addSeats.other": {
    source: "actionCard.title.addSeats",
    branch: "other",
    text: {
      "en": "Add {count} seats",
      "es": "Agregar {count} puestos",
      "pt-br": "Adicionar {count} licenças",
      "ru": "Добавить места: {count}",
      "ko": "시트 {count}개 추가",
      "ja": "シートを {count} 席追加",
      "zh-cn": "加 {count} 个席位",
      "zh-tw": "增加 {count} 個席位",
    },
  },
  "actionCard.verb.addSeats": {
    source: "actionCard.verb.addSeats",
    text: {
      "en": "Add seats",
      "es": "Agregar puestos",
      "pt-br": "Adicionar licenças",
      "ru": "Добавить места",
      "ko": "시트 추가",
      "ja": "シートを追加",
      "zh-cn": "加席位",
      "zh-tw": "增加席位",
    },
  },
  "actionCard.field.for": {
    source: "actionCard.field.for",
    text: {
      "en": "For",
      "es": "Para",
      "pt-br": "Finalidade",
      "ru": "Для чего",
      "ko": "용도",
      "ja": "用途",
      "zh-cn": "用来",
      "zh-tw": "用途",
    },
  },
  "actionCard.seats.purpose.agent": {
    source: "actionCard.seats.purpose.agent",
    text: {
      "en": "Create agent {name}",
      "es": "Crear agente {name}",
      "pt-br": "Criar agente {name}",
      "ru": "Создать агента {name}",
      "ko": "{name} 에이전트 만들기",
      "ja": "エージェント {name} を作成",
      "zh-cn": "创建 Agent {name}",
      "zh-tw": "建立 Agent {name}",
    },
  },
  "actionCard.seats.purpose.assistant": {
    source: "actionCard.seats.purpose.assistant",
    text: {
      "en": "Create a personal assistant",
      "es": "Crear un asistente personal",
      "pt-br": "Criar assistente pessoal",
      "ru": "Создать личного ассистента",
      "ko": "개인 어시스턴트 만들기",
      "ja": "パーソナルアシスタントを作成",
      "zh-cn": "创建个人助理",
      "zh-tw": "建立個人助理",
    },
  },
  "actionCard.seats.purpose.invite": {
    source: "actionCard.seats.purpose.invite",
    text: {
      "en": "Invite {emails}",
      "es": "Invitar a {emails}",
      "pt-br": "Convidar {emails}",
      "ru": "Пригласить: {emails}",
      "ko": "{emails} 초대",
      "ja": "{emails} を招待",
      "zh-cn": "邀请 {emails}",
      "zh-tw": "邀請 {emails}",
    },
  },
  "actionCard.seats.purpose.promoteMember": {
    source: "actionCard.seats.purpose.promoteMember",
    text: {
      "en": "Make {name} a member",
      "es": "Convertir a {name} en miembro",
      "pt-br": "Tornar {name} membro",
      "ru": "Назначить участником: {name}",
      "ko": "{name} 님을 멤버로 전환",
      "ja": "{name} をメンバーにする",
      "zh-cn": "把 {name} 转为成员",
      "zh-tw": "將 {name} 轉為成員",
    },
  },
  "actionCard.seats.purpose.promoteAdmin": {
    source: "actionCard.seats.purpose.promoteAdmin",
    text: {
      "en": "Make {name} an admin",
      "es": "Convertir a {name} en administrador",
      "pt-br": "Tornar {name} administrador",
      "ru": "Назначить администратором: {name}",
      "ko": "{name} 님을 관리자로 전환",
      "ja": "{name} を管理者にする",
      "zh-cn": "把 {name} 转为管理员",
      "zh-tw": "將 {name} 轉為管理員",
    },
  },
  "actionCard.seats.purpose.join": {
    source: "actionCard.seats.purpose.join",
    text: {
      "en": "Let {name} join",
      "es": "Permitir que {name} se una",
      "pt-br": "Permitir que {name} entre",
      "ru": "Разрешить присоединиться: {name}",
      "ko": "{name} 님 참여 허용",
      "ja": "{name} の参加を許可",
      "zh-cn": "让 {name} 加入",
      "zh-tw": "讓 {name} 加入",
    },
  },
  "actionCard.seats.notice.invite": {
    source: "actionCard.seats.notice.invite",
    text: {
      "en": "{server} is out of seats. Adding them sends these invites.",
      "es": "{server} se quedó sin puestos. Al agregarlos, se enviarán estas invitaciones.",
      "pt-br": "{server} está sem licenças livres. Ao adicioná-las, estes convites serão enviados.",
      "ru": "На сервере {server} закончились места. После их добавления эти приглашения будут отправлены.",
      "ko": "{server} 서버의 시트가 다 찼어요. 시트를 추가하면 이 초대가 발송돼요.",
      "ja": "{server} に空きシートがありません。シートを追加すると、これらの招待が送信されます。",
      "zh-cn": "{server} 的席位用满了。加好后会直接发出这些邀请。",
      "zh-tw": "{server} 的席位已用完。增加席位後，就會傳送這些邀請。",
    },
  },
  "actionCard.seats.notice.promoteMember": {
    source: "actionCard.seats.notice.promoteMember",
    text: {
      "en": "{server} is out of seats. Adding one makes {name} a member.",
      "es": "{server} se quedó sin puestos. Al agregar uno, {name} pasará a ser miembro.",
      "pt-br": "{server} está sem licenças livres. Ao adicionar uma, {name} passa a ser membro.",
      "ru": "На сервере {server} закончились места. После добавления места {name} станет участником.",
      "ko": "{server} 서버의 시트가 다 찼어요. 시트를 1개 추가하면 {name} 님이 멤버가 돼요.",
      "ja": "{server} に空きシートがありません。シートを 1 席追加すると、{name} がメンバーになります。",
      "zh-cn": "{server} 的席位用满了。加好后会直接把 {name} 转为成员。",
      "zh-tw": "{server} 的席位已用完。增加一個席位後，{name} 就會轉為成員。",
    },
  },
  "actionCard.seats.notice.promoteAdmin": {
    source: "actionCard.seats.notice.promoteAdmin",
    text: {
      "en": "{server} is out of seats. Adding one makes {name} an admin.",
      "es": "{server} se quedó sin puestos. Al agregar uno, {name} pasará a ser administrador.",
      "pt-br": "{server} está sem licenças livres. Ao adicionar uma, {name} passa a ser administrador.",
      "ru": "На сервере {server} закончились места. После добавления места {name} станет администратором.",
      "ko": "{server} 서버의 시트가 다 찼어요. 시트를 1개 추가하면 {name} 님이 관리자가 돼요.",
      "ja": "{server} に空きシートがありません。シートを 1 席追加すると、{name} が管理者になります。",
      "zh-cn": "{server} 的席位用满了。加好后会直接把 {name} 转为管理员。",
      "zh-tw": "{server} 的席位已用完。增加一個席位後，{name} 就會轉為管理員。",
    },
  },
  "actionCard.seats.notice.join": {
    source: "actionCard.seats.notice.join",
    text: {
      "en": "{server} is out of seats. Once one is added, {name} can open the link again to join.",
      "es": "{server} se quedó sin puestos. Cuando se agregue uno, {name} podrá volver a abrir el enlace para unirse.",
      "pt-br": "{server} está sem licenças livres. Assim que uma for adicionada, {name} poderá abrir o link de novo para entrar.",
      "ru": "На сервере {server} закончились места. Когда место будет добавлено, {name} сможет снова открыть ссылку и присоединиться.",
      "ko": "{server} 서버의 시트가 다 찼어요. 시트를 1개 추가하면 {name} 님이 링크를 다시 열어 참여할 수 있어요.",
      "ja": "{server} に空きシートがありません。シートが 1 席追加されると、{name} がもう一度リンクを開いて参加できるようになります。",
      "zh-cn": "{server} 的席位用满了。加好后，{name} 再打开链接就能加入。",
      "zh-tw": "{server} 的席位已用完。增加一個席位後，{name} 再次開啟連結即可加入。",
    },
  },
  "actionCard.seats.notice.requester": {
    source: "actionCard.seats.notice.requester",
    text: {
      "en": "{server} is out of seats. Once they're added, {requester} can go ahead.",
      "es": "{server} se quedó sin puestos. Cuando se agreguen, {requester} podrá continuar.",
      "pt-br": "{server} está sem licenças livres. Assim que forem adicionadas, {requester} poderá continuar.",
      "ru": "На сервере {server} закончились места. Когда их добавят, {requester} сможет продолжить.",
      "ko": "{server} 서버의 시트가 다 찼어요. 시트를 추가하면 {requester} 님이 계속 진행할 수 있어요.",
      "ja": "{server} に空きシートがありません。シートが追加されると、{requester} が操作を続行できます。",
      "zh-cn": "{server} 的席位用满了。加好后 {requester} 就可以接着去做。",
      "zh-tw": "{server} 的席位已用完。增加席位後，{requester} 就能繼續進行。",
    },
  },
  // Card-only copy for agent:approve_call (antiproton held-call approvals, translated here).
  "actionCard.title.approveCall": {
    source: null,
    text: {
      "en": "Approve a call by {agent}",
      "es": "Aprobar una llamada de {agent}",
      "pt-br": "Aprovar uma chamada de {agent}",
      "ru": "Одобрить вызов агента {agent}",
      "ko": "{agent}의 호출 승인",
      "ja": "{agent} の呼び出しを承認",
      "zh-cn": "批准 {agent} 的一次调用",
      "zh-tw": "核准 {agent} 的一次呼叫",
    },
  },
  "actionCard.approveCall.heldByPolicy": {
    source: null,
    text: {
      "en": "{agent}'s tool policy holds this call until someone decides.",
      "es": "La política de herramientas de {agent} retiene esta llamada hasta que alguien decida.",
      "pt-br": "A política de ferramentas de {agent} retém esta chamada até que alguém decida.",
      "ru": "Политика инструментов агента {agent} задерживает этот вызов, пока кто-нибудь не решит.",
      "ko": "{agent}의 도구 정책에 따라 누군가 결정할 때까지 이 호출이 보류돼요.",
      "ja": "{agent} のツールポリシーにより、誰かが決めるまでこの呼び出しは保留されます。",
      "zh-cn": "{agent} 的工具策略拦下了这次调用，等有人做决定。",
      "zh-tw": "{agent} 的工具政策攔下了這次呼叫，等有人做決定。",
    },
  },
  "actionCard.approveCall.heldByAgent": {
    source: null,
    text: {
      "en": "{agent} asked for a person to approve this call.",
      "es": "{agent} pidió que una persona apruebe esta llamada.",
      "pt-br": "{agent} pediu que uma pessoa aprove esta chamada.",
      "ru": "Агент {agent} попросил, чтобы этот вызов одобрил человек.",
      "ko": "{agent}이(가) 이 호출을 사람이 승인해 달라고 요청했어요.",
      "ja": "{agent} が、この呼び出しを人が承認するよう求めました。",
      "zh-cn": "{agent} 请人来批准这次调用。",
      "zh-tw": "{agent} 請人來核准這次呼叫。",
    },
  },
  "actionCard.approveCall.ownerGone": {
    source: null,
    text: {
      "en": "{agent}'s owner is no longer on this server, so a server owner or admin decides.",
      "es": "El propietario de {agent} ya no está en este servidor, así que decide un propietario o administrador del servidor.",
      "pt-br": "O proprietário de {agent} não está mais neste servidor, então um proprietário ou administrador do servidor decide.",
      "ru": "Владельца агента {agent} больше нет на этом сервере, поэтому решает владелец или администратор сервера.",
      "ko": "{agent}의 소유자가 더 이상 이 서버에 없어서 서버 소유자나 관리자가 결정해요.",
      "ja": "{agent} のオーナーはもうこのサーバーにいないため、サーバーのオーナーか管理者が決めます。",
      "zh-cn": "{agent} 的 owner 已不在这个服务器，由服务器的 owner 或管理员来决定。",
      "zh-tw": "{agent} 的擁有者已不在這個伺服器，由伺服器的擁有者或管理員來決定。",
    },
  },
  "actionCard.approveCall.field.call": {
    source: null,
    text: {
      "en": "Call",
      "es": "Llamada",
      "pt-br": "Chamada",
      "ru": "Вызов",
      "ko": "호출",
      "ja": "呼び出し",
      "zh-cn": "调用",
      "zh-tw": "呼叫",
    },
  },
  "actionCard.approveCall.field.plugin": {
    source: null,
    text: {
      "en": "Plugin",
      "es": "Plugin",
      "pt-br": "Plugin",
      "ru": "Плагин",
      "ko": "플러그인",
      "ja": "プラグイン",
      "zh-cn": "插件",
      "zh-tw": "外掛",
    },
  },
  "actionCard.approveCall.field.request": {
    source: null,
    text: {
      "en": "Request",
      "es": "Solicitud",
      "pt-br": "Requisição",
      "ru": "Запрос",
      "ko": "요청",
      "ja": "リクエスト",
      "zh-cn": "请求",
      "zh-tw": "請求",
    },
  },
  "actionCard.approveCall.whatRuns": {
    source: null,
    text: {
      "en": "What runs",
      "es": "Lo que se ejecuta",
      "pt-br": "O que será executado",
      "ru": "Что выполнится",
      "ko": "실행될 내용",
      "ja": "実行される内容",
      "zh-cn": "将要执行的内容",
      "zh-tw": "將要執行的內容",
    },
  },
  "actionCard.approveCall.truncated": {
    source: null,
    text: {
      "en": "(cut short by antiproton)",
      "es": "(acortado por antiproton)",
      "pt-br": "(encurtado pelo antiproton)",
      "ru": "(сокращено antiproton)",
      "ko": "(antiproton이 줄임)",
      "ja": "（antiproton により省略）",
      "zh-cn": "（已被 antiproton 截断）",
      "zh-tw": "（已被 antiproton 截斷）",
    },
  },
  "actionCard.approveCall.withheld": {
    source: null,
    text: {
      "en": "antiproton could not open this agent's sealed values, so the arguments are withheld. You can still decide.",
      "es": "antiproton no pudo abrir los valores sellados de este agente, así que los argumentos no se muestran. Aun así puedes decidir.",
      "pt-br": "O antiproton não conseguiu abrir os valores selados deste agente, então os argumentos não são mostrados. Você ainda pode decidir.",
      "ru": "antiproton не смог открыть защищённые значения этого агента, поэтому аргументы скрыты. Решение принять всё равно можно.",
      "ko": "antiproton이 이 에이전트의 봉인된 값을 열 수 없어 인수를 표시하지 않아요. 그래도 결정할 수 있어요.",
      "ja": "antiproton がこのエージェントの封印された値を開けなかったため、引数は表示されません。それでも決定できます。",
      "zh-cn": "antiproton 无法打开这个 agent 的加密值，所以不显示参数。你仍然可以做决定。",
      "zh-tw": "antiproton 無法開啟這個代理的加密值，所以不顯示參數。你仍然可以做決定。",
    },
  },
  "actionCard.approveCall.whatApprovingDoes": {
    source: null,
    text: {
      "en": "What approving does",
      "es": "Qué hace aprobar",
      "pt-br": "O que aprovar faz",
      "ru": "Что произойдёт при одобрении",
      "ko": "승인하면 일어나는 일",
      "ja": "承認するとどうなるか",
      "zh-cn": "批准后会怎样",
      "zh-tw": "核准後會怎樣",
    },
  },
  "actionCard.approveCall.expires": {
    source: null,
    text: {
      "en": "Expires",
      "es": "Vence",
      "pt-br": "Expira",
      "ru": "Истекает",
      "ko": "만료",
      "ja": "期限",
      "zh-cn": "过期时间",
      "zh-tw": "到期時間",
    },
  },
  "actionCard.verb.decideCall": {
    source: null,
    text: {
      "en": "Decide",
      "es": "Decidir",
      "pt-br": "Decidir",
      "ru": "Решить",
      "ko": "결정하기",
      "ja": "決定する",
      "zh-cn": "做决定",
      "zh-tw": "做決定",
    },
  },
  "actionCard.approveCall.form.title": {
    source: null,
    text: {
      "en": "Approve or deny this call",
      "es": "Aprobar o rechazar esta llamada",
      "pt-br": "Aprovar ou negar esta chamada",
      "ru": "Одобрить или отклонить вызов",
      "ko": "이 호출 승인 또는 거부",
      "ja": "この呼び出しを承認または拒否",
      "zh-cn": "批准或拒绝这次调用",
      "zh-tw": "核准或拒絕這次呼叫",
    },
  },
  "actionCard.approveCall.form.description": {
    source: null,
    text: {
      "en": "Approving runs the call once, exactly as shown; denying runs nothing. Either way the agent is told.",
      "es": "Aprobar ejecuta la llamada una vez, tal como se muestra; rechazar no ejecuta nada. En ambos casos se avisa al agente.",
      "pt-br": "Aprovar executa a chamada uma vez, exatamente como mostrado; negar não executa nada. Em ambos os casos o agente é avisado.",
      "ru": "При одобрении вызов выполнится один раз, ровно как показано; при отклонении ничего не выполнится. В обоих случаях агент узнает о решении.",
      "ko": "승인하면 표시된 그대로 호출이 한 번 실행되고, 거부하면 아무것도 실행되지 않아요. 어느 쪽이든 에이전트에게 알려요.",
      "ja": "承認すると、表示どおりに呼び出しが一度だけ実行されます。拒否すると何も実行されません。どちらの場合もエージェントに伝えられます。",
      "zh-cn": "批准会按显示的内容执行一次；拒绝则什么都不执行。无论哪种，agent 都会收到通知。",
      "zh-tw": "核准會按顯示的內容執行一次；拒絕則什麼都不執行。無論哪種，代理都會收到通知。",
    },
  },
  "actionCard.approveCall.form.decision": {
    source: null,
    text: {
      "en": "Decision",
      "es": "Decisión",
      "pt-br": "Decisão",
      "ru": "Решение",
      "ko": "결정",
      "ja": "決定",
      "zh-cn": "决定",
      "zh-tw": "決定",
    },
  },
  "actionCard.approveCall.form.approve": {
    source: null,
    text: {
      "en": "Approve",
      "es": "Aprobar",
      "pt-br": "Aprovar",
      "ru": "Одобрить",
      "ko": "승인",
      "ja": "承認",
      "zh-cn": "批准",
      "zh-tw": "核准",
    },
  },
  "actionCard.approveCall.form.deny": {
    source: null,
    text: {
      "en": "Deny",
      "es": "Rechazar",
      "pt-br": "Negar",
      "ru": "Отклонить",
      "ko": "거부",
      "ja": "拒否",
      "zh-cn": "拒绝",
      "zh-tw": "拒絕",
    },
  },
  "actionCard.approveCall.form.submit": {
    source: null,
    text: {
      "en": "Submit decision",
      "es": "Enviar decisión",
      "pt-br": "Enviar decisão",
      "ru": "Отправить решение",
      "ko": "결정 제출",
      "ja": "決定を送信",
      "zh-cn": "提交决定",
      "zh-tw": "送出決定",
    },
  },
  "actionCard.approveCall.form.submitApprove": {
    source: null,
    text: {
      "en": "Approve this call",
      "es": "Aprobar esta llamada",
      "pt-br": "Aprovar esta chamada",
      "ru": "Одобрить вызов",
      "ko": "이 호출 승인",
      "ja": "この呼び出しを承認",
      "zh-cn": "批准这次调用",
      "zh-tw": "核准這次呼叫",
    },
  },
  "actionCard.approveCall.form.submitDeny": {
    source: null,
    text: {
      "en": "Deny this call",
      "es": "Rechazar esta llamada",
      "pt-br": "Negar esta chamada",
      "ru": "Отклонить вызов",
      "ko": "이 호출 거부",
      "ja": "この呼び出しを拒否",
      "zh-cn": "拒绝这次调用",
      "zh-tw": "拒絕這次呼叫",
    },
  },
  // Card-only copy for assistant:owner_action (#proj-assistant:#19). Translated for cards with their own copy (`view`,
  // e.g. moveAgent). A card without one shows Raft's English phrase and description, and the builder keeps that
  // whole card English, frame and form included: a translated frame around Raft's English read worse than
  // all-English (Sage). The generic title below stays English for that reason.
  "actionCard.title.assistantOwnerAction": {
    source: null,
    text: {
      "en": "{assistant} wants to {phrase} as you",
    },
  },
  "actionCard.assistantOwnerAction.whatHappens": {
    source: null,
    text: {
      "en": "What happens",
      "es": "Qué ocurrirá",
      "pt-br": "O que acontece",
      "ru": "Что произойдёт",
      "ko": "진행되는 일",
      "ja": "実行される内容",
      "zh-cn": "会发生什么",
      "zh-tw": "會發生什麼",
    },
  },
  "actionCard.assistantOwnerAction.askedBy": {
    source: null,
    text: {
      "en": "{assistant} asked for this. If you didn't ask {assistant} to do it, decline.",
      "es": "{assistant} lo pidió. Si no le pediste a {assistant} que lo hiciera, recházalo.",
      "pt-br": "{assistant} pediu isto. Se você não pediu para {assistant} fazer isso, recuse.",
      "ru": "Запрос от ассистента {assistant}. Если вы его об этом не просили, отклоните.",
      "ko": "{assistant}이(가) 요청했어요. {assistant}에게 이 일을 부탁한 적이 없다면 거절하세요.",
      "ja": "{assistant} がこれを求めています。{assistant} に頼んでいなければ、拒否してください。",
      "zh-cn": "这是 {assistant} 发起的。如果你没有让 {assistant} 做这件事，请拒绝。",
      "zh-tw": "這是 {assistant} 發起的。如果你沒有讓 {assistant} 做這件事，請拒絕。",
    },
  },
  "actionCard.verb.decideOwnerAction": {
    source: null,
    text: {
      "en": "Confirm or decline",
      "es": "Confirmar o rechazar",
      "pt-br": "Confirmar ou recusar",
      "ru": "Подтвердить/отклонить",
      "ko": "확인 또는 거절",
      "ja": "確認または拒否",
      "zh-cn": "确认或拒绝",
      "zh-tw": "確認或拒絕",
    },
  },
  "actionCard.assistantOwnerAction.form.title": {
    source: null,
    text: {
      "en": "Confirm or decline",
      "es": "Confirmar o rechazar",
      "pt-br": "Confirmar ou recusar",
      "ru": "Подтвердить или отклонить",
      "ko": "확인 또는 거절",
      "ja": "確認または拒否",
      "zh-cn": "确认或拒绝",
      "zh-tw": "確認或拒絕",
    },
  },
  "actionCard.assistantOwnerAction.form.description": {
    source: null,
    text: {
      "en": "Confirm runs it now, as you. Decline runs nothing.",
      "es": "Confirmar lo ejecuta ahora, en tu nombre. Rechazar no ejecuta nada.",
      "pt-br": "Confirmar executa agora, em seu nome. Recusar não executa nada.",
      "ru": "При подтверждении действие выполнится сейчас от вашего имени. При отклонении ничего не выполнится.",
      "ko": "확인하면 지금 바로 내 이름으로 실행돼요. 거절하면 아무것도 실행되지 않아요.",
      "ja": "確認すると、あなたの代わりに今すぐ実行されます。拒否すると何も実行されません。",
      "zh-cn": "确认后立即以你的身份执行。拒绝则什么都不执行。",
      "zh-tw": "確認後立即以你的身分執行。拒絕則什麼都不執行。",
    },
  },
  "actionCard.assistantOwnerAction.form.decision": {
    source: null,
    text: {
      "en": "Your decision",
      "es": "Tu decisión",
      "pt-br": "Sua decisão",
      "ru": "Ваше решение",
      "ko": "결정",
      "ja": "あなたの判断",
      "zh-cn": "你的决定",
      "zh-tw": "你的決定",
    },
  },
  "actionCard.assistantOwnerAction.form.confirm": {
    source: null,
    text: {
      "en": "Confirm",
      "es": "Confirmar",
      "pt-br": "Confirmar",
      "ru": "Подтвердить",
      "ko": "확인",
      "ja": "確認",
      "zh-cn": "确认",
      "zh-tw": "確認",
    },
  },
  "actionCard.assistantOwnerAction.form.decline": {
    source: null,
    text: {
      "en": "Decline",
      "es": "Rechazar",
      "pt-br": "Recusar",
      "ru": "Отклонить",
      "ko": "거절",
      "ja": "拒否",
      "zh-cn": "拒绝",
      "zh-tw": "拒絕",
    },
  },
  "actionCard.assistantOwnerAction.form.submit": {
    source: null,
    text: {
      "en": "Send",
      "es": "Enviar",
      "pt-br": "Enviar",
      "ru": "Отправить",
      "ko": "보내기",
      "ja": "送信",
      "zh-cn": "发送",
      "zh-tw": "傳送",
    },
  },
  "actionCard.title.assistantOwnerAction.moveAgent": {
    source: null,
    text: {
      "en": "{assistant} wants to move {agent} to {to} as you",
      "es": "{assistant} quiere mover a {agent} a {to} en tu nombre",
      "pt-br": "{assistant} quer mover {agent} para {to} em seu nome",
      "ru": "{assistant} хочет от вашего имени перенести агента {agent} на компьютер {to}",
      "ko": "{assistant}이(가) 내 이름으로 {agent}을(를) {to}(으)로 옮기려고 해요",
      "ja": "{assistant} があなたの代わりに {agent} を {to} に移そうとしています",
      "zh-cn": "{assistant} 想以你的身份把 {agent} 迁移到 {to}",
      "zh-tw": "{assistant} 想以你的身分把 {agent} 遷移到 {to}",
    },
  },
  "actionCard.assistantOwnerAction.moveAgent.description": {
    source: null,
    text: {
      "en": "Moves {agent} from {from} to {to}. {agent} stops its current turn, its workspace folder moves to {to}, and it starts again there. It takes a few minutes, longer for a large workspace. Files outside its workspace folder stay on {from}.",
      "es": "Mueve a {agent} de {from} a {to}. {agent} detiene su turno actual, la carpeta de su espacio de trabajo se mueve a {to} y vuelve a empezar allí. Tarda unos minutos, más si el espacio de trabajo es grande. Los archivos fuera de la carpeta de su espacio de trabajo se quedan en {from}.",
      "pt-br": "Move {agent} de {from} para {to}. {agent} interrompe o turno atual, a pasta do espaço de trabalho vai para {to} e ele recomeça lá. Leva alguns minutos, mais se o espaço de trabalho for grande. Arquivos fora da pasta do espaço de trabalho ficam em {from}.",
      "ru": "Агент {agent} будет перенесён с компьютера {from} на компьютер {to}: он завершит текущий ход, его рабочая папка переместится на {to}, и там он запустится снова. Это займёт несколько минут, а для большого рабочего пространства — дольше. Файлы вне рабочей папки останутся на компьютере {from}.",
      "ko": "{agent}을(를) {from}에서 {to}(으)로 옮겨요. {agent}은(는) 현재 턴을 멈추고, 워크스페이스 폴더가 {to}(으)로 옮겨진 뒤 그곳에서 다시 시작해요. 몇 분 걸리고, 워크스페이스가 크면 더 오래 걸려요. 워크스페이스 폴더 밖의 파일은 {from}에 남아요.",
      "ja": "{agent} を {from} から {to} に移します。{agent} は現在のターンを停止し、ワークスペースフォルダーが {to} に移り、そこで再開します。数分かかり、ワークスペースが大きいとさらにかかります。ワークスペースフォルダー外のファイルは {from} に残ります。",
      "zh-cn": "把 {agent} 从 {from} 迁移到 {to}。{agent} 会停下当前这一轮，工作区文件夹迁移到 {to}，然后在那里重新开始。需要几分钟，工作区大的话更久。工作区文件夹以外的文件留在 {from}。",
      "zh-tw": "把 {agent} 從 {from} 遷移到 {to}。{agent} 會停下目前這一輪，工作區資料夾遷移到 {to}，然後在那裡重新開始。需要幾分鐘，工作區大的話更久。工作區資料夾以外的檔案留在 {from}。",
    },
  },
  "actionCard.assistantOwnerAction.moveAgent.descriptionNoSource": {
    source: null,
    text: {
      "en": "Moves {agent} to {to}. {agent} stops its current turn, its workspace folder moves to {to}, and it starts again there. It takes a few minutes, longer for a large workspace.",
      "es": "Mueve a {agent} a {to}. {agent} detiene su turno actual, la carpeta de su espacio de trabajo se mueve a {to} y vuelve a empezar allí. Tarda unos minutos, más si el espacio de trabajo es grande.",
      "pt-br": "Move {agent} para {to}. {agent} interrompe o turno atual, a pasta do espaço de trabalho vai para {to} e ele recomeça lá. Leva alguns minutos, mais se o espaço de trabalho for grande.",
      "ru": "Агент {agent} будет перенесён на компьютер {to}: он завершит текущий ход, его рабочая папка переместится на {to}, и там он запустится снова. Это займёт несколько минут, а для большого рабочего пространства — дольше.",
      "ko": "{agent}을(를) {to}(으)로 옮겨요. {agent}은(는) 현재 턴을 멈추고, 워크스페이스 폴더가 {to}(으)로 옮겨진 뒤 그곳에서 다시 시작해요. 몇 분 걸리고, 워크스페이스가 크면 더 오래 걸려요.",
      "ja": "{agent} を {to} に移します。{agent} は現在のターンを停止し、ワークスペースフォルダーが {to} に移り、そこで再開します。数分かかり、ワークスペースが大きいとさらにかかります。",
      "zh-cn": "把 {agent} 迁移到 {to}。{agent} 会停下当前这一轮，工作区文件夹迁移到 {to}，然后在那里重新开始。需要几分钟，工作区大的话更久。",
      "zh-tw": "把 {agent} 遷移到 {to}。{agent} 會停下目前這一輪，工作區資料夾遷移到 {to}，然後在那裡重新開始。需要幾分鐘，工作區大的話更久。",
    },
  },
  // The result line of an owner-action card with its own copy (`view`); the assistant's event stays English.
  "actionCard.result.assistantOwnerAction.declined": {
    source: null,
    text: {
      "en": "Declined. Nothing changed.",
      "es": "Rechazado. No cambió nada.",
      "pt-br": "Recusado. Nada mudou.",
      "ru": "Отклонено. Ничего не изменилось.",
      "ko": "거절했어요. 바뀐 것은 없어요.",
      "ja": "拒否しました。何も変わっていません。",
      "zh-cn": "已拒绝，什么都没有改。",
      "zh-tw": "已拒絕，什麼都沒有改。",
    },
  },
  "actionCard.result.assistantOwnerAction.unknown": {
    source: null,
    text: {
      "en": "Confirmed, but Raft didn't hear back in time, so it may have run.",
      "es": "Confirmado, pero Raft no recibió respuesta a tiempo, así que puede que se haya ejecutado.",
      "pt-br": "Confirmado, mas o Raft não recebeu resposta a tempo, então pode ter sido executado.",
      "ru": "Подтверждено, но Raft не получил ответа вовремя, так что действие могло выполниться.",
      "ko": "확인했지만 Raft가 제때 응답을 받지 못했어요. 이미 실행됐을 수도 있어요.",
      "ja": "確認しましたが、Raft に時間内に応答がなかったため、実行された可能性があります。",
      "zh-cn": "已确认，但 Raft 没有及时收到回应，可能已经执行了。",
      "zh-tw": "已確認，但 Raft 沒有及時收到回應，可能已經執行了。",
    },
  },
  "actionCard.result.assistantOwnerAction.failed": {
    source: null,
    text: {
      "en": "Confirmed, but it failed: {error}",
      "es": "Confirmado, pero falló: {error}",
      "pt-br": "Confirmado, mas falhou: {error}",
      "ru": "Подтверждено, но не выполнено: {error}",
      "ko": "확인했지만 실패했어요: {error}",
      "ja": "確認しましたが、失敗しました: {error}",
      "zh-cn": "已确认，但失败了：{error}",
      "zh-tw": "已確認，但失敗了：{error}",
    },
  },
  "actionCard.result.assistantOwnerAction.moveStarted": {
    source: null,
    text: {
      "en": "Started moving {agent} to {to}. {agent} starts again there.",
      "es": "Se empezó a mover a {agent} a {to}. {agent} volverá a empezar allí.",
      "pt-br": "Começou a mover {agent} para {to}. {agent} recomeça lá.",
      "ru": "Перенос агента {agent} на компьютер {to} начат. Там он запустится снова.",
      "ko": "{agent}을(를) {to}(으)로 옮기기 시작했어요. {agent}은(는) 그곳에서 다시 시작해요.",
      "ja": "{agent} の {to} への移動を開始しました。{agent} はそこで再開します。",
      "zh-cn": "已开始把 {agent} 迁移到 {to}，{agent} 会在那里重新开始。",
      "zh-tw": "已開始把 {agent} 遷移到 {to}，{agent} 會在那裡重新開始。",
    },
  },
  "actionCard.result.assistantOwnerAction.arrivesBy": {
    source: null,
    text: {
      "en": "Should arrive",
      "es": "Debería llegar",
      "pt-br": "Deve chegar",
      "ru": "Ожидаемое завершение",
      "ko": "도착 예정",
      "ja": "到着予定",
      "zh-cn": "预计到达",
      "zh-tw": "預計抵達",
    },
  },
  // Card-only copy for request:prepare (RFC 085 §4.4): the frame around a route's template. Its form and its
  // declined and unknown lines reuse the owner-action copy above, which says the same thing.
  "actionCard.preparedRequest.preparedFor": {
    source: null,
    text: {
      "en": "{agent} prepared this for {person} to confirm.",
      "es": "{agent} preparó esto para que {person} lo confirme.",
      "pt-br": "{agent} preparou isto para {person} confirmar.",
      "ru": "Подготовлено агентом {agent}. Подтвердить может {person}.",
      "ko": "{agent}이(가) {person}의 확인을 받으려고 준비했어요.",
      "ja": "{agent} が {person} の確認用に準備しました。",
      "zh-cn": "{agent} 准备了这个请求，等待 {person} 确认。",
      "zh-tw": "{agent} 準備了這個請求，等待 {person} 確認。",
    },
  },
  "actionCard.preparedRequest.changed": {
    source: null,
    text: {
      "en": "This changed since it was prepared. Check it again before you confirm.",
      "es": "Esto cambió desde que se preparó. Revísalo de nuevo antes de confirmar.",
      "pt-br": "Isto mudou desde que foi preparado. Confira de novo antes de confirmar.",
      "ru": "С момента подготовки это изменилось. Проверьте ещё раз перед подтверждением.",
      "ko": "준비된 뒤로 내용이 바뀌었어요. 확인하기 전에 다시 살펴보세요.",
      "ja": "準備された後に内容が変わりました。確認する前にもう一度見直してください。",
      "zh-cn": "准备之后内容有变化，确认前请再核对一遍。",
      "zh-tw": "準備之後內容有變化，確認前請再核對一遍。",
    },
  },
  "actionCard.preparedRequest.refused": {
    source: null,
    text: {
      "en": "The last try didn't go through ({code}). You can try again.",
      "es": "El último intento no se completó ({code}). Puedes volver a intentarlo.",
      "pt-br": "A última tentativa não deu certo ({code}). Você pode tentar de novo.",
      "ru": "Последняя попытка не удалась ({code}). Можно попробовать ещё раз.",
      "ko": "마지막 시도가 처리되지 않았어요({code}). 다시 시도할 수 있어요.",
      "ja": "前回の試行は完了しませんでした（{code}）。もう一度試せます。",
      "zh-cn": "上一次尝试没有成功（{code}），可以再试一次。",
      "zh-tw": "上一次嘗試沒有成功（{code}），可以再試一次。",
    },
  },
  "actionCard.preparedRequest.changedUnavailable": {
    source: null,
    text: {
      "en": "This changed since it was prepared and can't be confirmed any more. The agent was told.",
      "es": "Esto cambió desde que se preparó y ya no se puede confirmar. Se avisó al agente.",
      "pt-br": "Isto mudou desde que foi preparado e não pode mais ser confirmado. O agente foi avisado.",
      "ru": "С момента подготовки это изменилось, и подтвердить это уже нельзя. Агент уведомлён.",
      "ko": "준비된 뒤로 내용이 바뀌어 더 이상 확인할 수 없어요. 에이전트에게 알렸어요.",
      "ja": "準備された後に内容が変わったため、もう確認できません。エージェントに伝えました。",
      "zh-cn": "准备之后内容有变化，已无法确认。已告知 Agent。",
      "zh-tw": "準備之後內容有變化，已無法確認。已告知 Agent。",
    },
  },
  // The RFC 085 delegable list's summary templates (services/delegableSummaryTemplates.ts): each title takes its
  // model's entries by name (EntityRefs the client names), each verb labels the confirm button.
  "actionCard.preparedRequest.agentStart.title": {
    source: null,
    text: {
      "en": "Start {agent}",
      "es": "Iniciar {agent}",
      "pt-br": "Iniciar {agent}",
      "ru": "Запустить {agent}",
      "ko": "{agent} 시작",
      "ja": "{agent} を起動",
      "zh-cn": "启动 {agent}",
      "zh-tw": "啟動 {agent}",
    },
  },
  "actionCard.preparedRequest.agentStart.verb": {
    source: null,
    text: {
      "en": "Start agent",
      "es": "Iniciar agente",
      "pt-br": "Iniciar agente",
      "ru": "Запустить агента",
      "ko": "에이전트 시작",
      "ja": "エージェントを起動",
      "zh-cn": "启动 Agent",
      "zh-tw": "啟動 Agent",
    },
  },
  "actionCard.preparedRequest.agentStop.title": {
    source: null,
    text: {
      "en": "Stop {agent}",
      "es": "Detener {agent}",
      "pt-br": "Parar {agent}",
      "ru": "Остановить {agent}",
      "ko": "{agent} 중지",
      "ja": "{agent} を停止",
      "zh-cn": "停止 {agent}",
      "zh-tw": "停止 {agent}",
    },
  },
  "actionCard.preparedRequest.agentStop.verb": {
    source: null,
    text: {
      "en": "Stop agent",
      "es": "Detener agente",
      "pt-br": "Parar agente",
      "ru": "Остановить агента",
      "ko": "에이전트 중지",
      "ja": "エージェントを停止",
      "zh-cn": "停止 Agent",
      "zh-tw": "停止 Agent",
    },
  },
  "actionCard.preparedRequest.removeChannelAdmin.title": {
    source: null,
    text: {
      "en": "Remove channel admin from {member} in {channel}",
      "es": "Quitar a {member} el rol de admin del canal {channel}",
      "pt-br": "Remover {member} da administração do canal {channel}",
      "ru": "Снять с {member} роль администратора канала {channel}",
      "ko": "{channel}에서 {member} 님의 채널 관리자 권한 해제",
      "ja": "{channel} で {member} のチャンネル管理者権限を解除",
      "zh-cn": "撤销 {member} 在 {channel} 的频道管理员",
      "zh-tw": "移除 {member} 在 {channel} 的頻道管理員身分",
    },
  },
  "actionCard.preparedRequest.removeChannelAdmin.verb": {
    source: null,
    text: {
      "en": "Remove channel admin",
      "es": "Quitar admin del canal",
      "pt-br": "Remover admin do canal",
      "ru": "Снять роль администратора",
      "ko": "채널 관리자 해제",
      "ja": "チャンネル管理者を解除",
      "zh-cn": "撤销频道管理员",
      "zh-tw": "移除頻道管理員",
    },
  },
  "actionCard.preparedRequest.field.member": {
    source: null,
    text: {
      "en": "Member",
      "es": "Miembro",
      "pt-br": "Membro",
      "ru": "Участник",
      "ko": "멤버",
      "ja": "メンバー",
      "zh-cn": "成员",
      "zh-tw": "成員",
    },
  },
  "actionCard.result.approveCall.approved": {
    source: null,
    text: {
      "en": "Approved. The call is running.",
      "es": "Aprobada. La llamada se está ejecutando.",
      "pt-br": "Aprovada. A chamada está em execução.",
      "ru": "Одобрено. Вызов выполняется.",
      "ko": "승인됐어요. 호출을 실행하고 있어요.",
      "ja": "承認されました。呼び出しを実行中です。",
      "zh-cn": "已批准，正在执行。",
      "zh-tw": "已核准，正在執行。",
    },
  },
  "actionCard.result.approveCall.executed": {
    source: null,
    text: {
      "en": "Approved and run.",
      "es": "Aprobada y ejecutada.",
      "pt-br": "Aprovada e executada.",
      "ru": "Одобрено и выполнено.",
      "ko": "승인되어 실행됐어요.",
      "ja": "承認され、実行されました。",
      "zh-cn": "已批准并已执行。",
      "zh-tw": "已核准並已執行。",
    },
  },
  "actionCard.result.approveCall.failed": {
    source: null,
    text: {
      "en": "Approved, but the call did not succeed.",
      "es": "Aprobada, pero la llamada no tuvo éxito.",
      "pt-br": "Aprovada, mas a chamada não teve sucesso.",
      "ru": "Одобрено, но вызов не удался.",
      "ko": "승인됐지만 호출이 성공하지 못했어요.",
      "ja": "承認されましたが、呼び出しは成功しませんでした。",
      "zh-cn": "已批准，但执行没有成功。",
      "zh-tw": "已核准，但執行沒有成功。",
    },
  },
  "actionCard.result.approveCall.denied": {
    source: null,
    text: {
      "en": "Denied. Nothing was run.",
      "es": "Rechazada. No se ejecutó nada.",
      "pt-br": "Negada. Nada foi executado.",
      "ru": "Отклонено. Ничего не выполнено.",
      "ko": "거부됐어요. 아무것도 실행되지 않았어요.",
      "ja": "拒否されました。何も実行されていません。",
      "zh-cn": "已拒绝，什么都没有执行。",
      "zh-tw": "已拒絕，什麼都沒有執行。",
    },
  },
  "actionCard.result.approveCall.expired": {
    source: null,
    text: {
      "en": "Nobody decided in time, so it expired. Nothing was run.",
      "es": "Nadie decidió a tiempo, así que venció. No se ejecutó nada.",
      "pt-br": "Ninguém decidiu a tempo, então expirou. Nada foi executado.",
      "ru": "Никто не принял решение вовремя, срок истёк. Ничего не выполнено.",
      "ko": "제때 아무도 결정하지 않아 만료됐어요. 아무것도 실행되지 않았어요.",
      "ja": "期限までに誰も決めなかったため期限切れになりました。何も実行されていません。",
      "zh-cn": "没人在期限内做决定，已过期，什么都没有执行。",
      "zh-tw": "沒人在期限內做決定，已過期，什麼都沒有執行。",
    },
  },
  "actionCard.result.approveCall.unavailable": {
    source: null,
    text: {
      "en": "antiproton no longer has this call. Nothing will run.",
      "es": "antiproton ya no tiene esta llamada. No se ejecutará nada.",
      "pt-br": "O antiproton não tem mais esta chamada. Nada será executado.",
      "ru": "У antiproton больше нет этого вызова. Ничего не выполнится.",
      "ko": "antiproton에 이 호출이 더 이상 없어요. 아무것도 실행되지 않아요.",
      "ja": "antiproton にはもうこの呼び出しがありません。何も実行されません。",
      "zh-cn": "antiproton 已没有这次调用，不会执行任何内容。",
      "zh-tw": "antiproton 已沒有這次呼叫，不會執行任何內容。",
    },
  },
  "actionCard.approveCall.field.decidedBy": {
    source: null,
    text: {
      "en": "Decided by",
      "es": "Decidido por",
      "pt-br": "Decidido por",
      "ru": "Кто решил",
      "ko": "결정한 사람",
      "ja": "決定者",
      "zh-cn": "决定人",
      "zh-tw": "決定者",
    },
  },
  "actionCard.approveCall.decidedBy.agentOwner": {
    source: null,
    text: {
      "en": "The agent's owner",
      "es": "El propietario del agente",
      "pt-br": "O proprietário do agente",
      "ru": "Владелец агента",
      "ko": "에이전트 소유자",
      "ja": "エージェントのオーナー",
      "zh-cn": "agent 的 owner",
      "zh-tw": "代理的擁有者",
    },
  },
  "actionCard.approveCall.decidedBy.serverOwner": {
    source: null,
    text: {
      "en": "A server owner",
      "es": "Un propietario del servidor",
      "pt-br": "Um proprietário do servidor",
      "ru": "Владелец сервера",
      "ko": "서버 소유자",
      "ja": "サーバーのオーナー",
      "zh-cn": "服务器 owner",
      "zh-tw": "伺服器擁有者",
    },
  },
  "actionCard.approveCall.decidedBy.serverAdmin": {
    source: null,
    text: {
      "en": "A server admin",
      "es": "Un administrador del servidor",
      "pt-br": "Um administrador do servidor",
      "ru": "Администратор сервера",
      "ko": "서버 관리자",
      "ja": "サーバーの管理者",
      "zh-cn": "服务器管理员",
      "zh-tw": "伺服器管理員",
    },
  },
  "actionCard.approveCall.decidedBy.console": {
    source: null,
    text: {
      "en": "The antiproton console",
      "es": "La consola de antiproton",
      "pt-br": "O console do antiproton",
      "ru": "Консоль antiproton",
      "ko": "antiproton 콘솔",
      "ja": "antiproton コンソール",
      "zh-cn": "antiproton 控制台",
      "zh-tw": "antiproton 主控台",
    },
  },
  "actionCard.approveCall.field.decidedAt": {
    source: null,
    text: {
      "en": "Decided",
      "es": "Decidido",
      "pt-br": "Decidido",
      "ru": "Когда решено",
      "ko": "결정 시각",
      "ja": "決定日時",
      "zh-cn": "决定时间",
      "zh-tw": "決定時間",
    },
  },
  "actionCard.approveCall.field.result": {
    source: null,
    text: {
      "en": "Result",
      "es": "Resultado",
      "pt-br": "Resultado",
      "ru": "Результат",
      "ko": "결과",
      "ja": "結果",
      "zh-cn": "结果",
      "zh-tw": "結果",
    },
  },
  "actionCard.approveCall.outcomeTruncated": {
    source: null,
    text: {
      "en": "(cut short)",
      "es": "(acortado)",
      "pt-br": "(encurtado)",
      "ru": "(сокращено)",
      "ko": "(줄임)",
      "ja": "（省略）",
      "zh-cn": "（已截断）",
      "zh-tw": "（已截斷）",
    },
  },
  "actionCard.approveCall.outcomeWithheld": {
    source: null,
    text: {
      "en": "The result is withheld.",
      "es": "El resultado no se muestra.",
      "pt-br": "O resultado não é mostrado.",
      "ru": "Результат скрыт.",
      "ko": "결과를 표시하지 않아요.",
      "ja": "結果は表示されません。",
      "zh-cn": "结果不予显示。",
      "zh-tw": "結果不予顯示。",
    },
  },
  // The frame's line under an expired card's title (#proj-apps:#40): a card
  // no one completed in time, other than a person's request or a question
  // card (their own lines). `date` is the card's served `expiresAt`, written
  // as the client writes the done line's time.
  "actionCard.expiredLine": {
    source: "actionCard.expiredLine",
    text: {
      "en": "Expired on {date}. Ask the agent to send a new request.",
      "es": "Venció el {date}. Pide al agente que envíe una nueva solicitud.",
      "pt-br": "Expirou em {date}. Peça ao agente para enviar uma nova solicitação.",
      "ru": "Срок истёк {date}. Попросите агента отправить новый запрос.",
      "ko": "{date}에 만료됐어요. 에이전트에게 새 요청을 보내 달라고 하세요.",
      "ja": "{date} に期限切れになりました。エージェントに新しいリクエストを送ってもらってください。",
      "zh-cn": "已于 {date} 过期。请让 Agent 重新发送请求。",
      "zh-tw": "已於 {date} 過期。請讓 Agent 重新傳送請求。",
    },
  },
  // The same line for a card a person sent under the 30-day rule (an owner's
  // agent:create sent back after a seat request, #proj-apps:#40, Kirby
  // 0971871a): `owner` is the person who sent it, by name; only while they
  // are a member here and not the viewer.
  "actionCard.expiredLineFromPerson": {
    source: "actionCard.expiredLineFromPerson",
    text: {
      "en": "Expired on {date}. Ask {owner} to send a new request.",
      "es": "Venció el {date}. Pide a {owner} que envíe una nueva solicitud.",
      "pt-br": "Expirou em {date}. Peça a {owner} para enviar uma nova solicitação.",
      "ru": "Срок истёк {date}. Попросите {owner} отправить новый запрос.",
      "ko": "{date}에 만료됐어요. {owner}님에게 새 요청을 보내 달라고 하세요.",
      "ja": "{date} に期限切れになりました。{owner} さんに新しいリクエストを送ってもらってください。",
      "zh-cn": "已于 {date} 过期。请让 {owner} 重新发送请求。",
      "zh-tw": "已於 {date} 過期。請讓 {owner} 重新傳送請求。",
    },
  },
  // The same line on the card the viewer sent themselves: no one else to ask.
  "actionCard.expiredLineOwn": {
    source: "actionCard.expiredLineOwn",
    text: {
      "en": "Expired on {date}. Send a new request.",
      "es": "Venció el {date}. Envía una nueva solicitud.",
      "pt-br": "Expirou em {date}. Envie uma nova solicitação.",
      "ru": "Срок истёк {date}. Отправьте новый запрос.",
      "ko": "{date}에 만료됐어요. 새 요청을 보내 주세요.",
      "ja": "{date} に期限切れになりました。新しいリクエストを送ってください。",
      "zh-cn": "已于 {date} 过期。请重新发送请求。",
      "zh-tw": "已於 {date} 過期。請重新傳送請求。",
    },
  },
  // The question card (`question:ask`, question-card spec §2.4, §5.8, §8): Raft's
  // own copy around an agent's questions, which stay the agent's plain text.
  // Card-only (source null) until the web draws them: the web catalogs now
  // hold the frame's lines it draws (A′'s chooseFirst and writeFirst, Other's
  // placeholder, answeredBy, waiting (the not-addressee line),
  // expired, withdrawn and closed, and a paged sheet's page, back and next), and these
  // name them; the rest follow when the web draws them. Title, button and sheet title are one word
  // (Answer Question / Answer Questions); the sheet's submit is Answer alone.
  "actionCard.question.title.one": {
    source: null,
    branch: "one",
    text: {
      "en": "Answer Question",
      "es": "Responder pregunta",
      "pt-br": "Responder pergunta",
      "ru": "Ответить на вопрос",
    },
  },
  "actionCard.question.title.other": {
    source: null,
    branch: "other",
    text: {
      "en": "Answer Questions",
      "es": "Responder preguntas",
      "pt-br": "Responder perguntas",
      "ru": "Ответить на вопросы",
      "ko": "질문에 답하기",
      "ja": "質問に回答",
      "zh-cn": "回答问题",
      "zh-tw": "回答問題",
    },
  },
  "actionCard.question.answer.one": {
    source: null,
    branch: "one",
    text: {
      "en": "Answer Question",
      "es": "Responder pregunta",
      "pt-br": "Responder pergunta",
      "ru": "Ответить на вопрос",
    },
  },
  "actionCard.question.answer.other": {
    source: null,
    branch: "other",
    text: {
      "en": "Answer Questions",
      "es": "Responder preguntas",
      "pt-br": "Responder perguntas",
      "ru": "Ответить на вопросы",
      "ko": "질문에 답하기",
      "ja": "質問に回答",
      "zh-cn": "回答问题",
      "zh-tw": "回答問題",
    },
  },
  "actionCard.question.form.title.one": {
    source: null,
    branch: "one",
    text: {
      "en": "Answer Question",
      "es": "Responder pregunta",
      "pt-br": "Responder pergunta",
      "ru": "Ответить на вопрос",
    },
  },
  "actionCard.question.form.title.other": {
    source: null,
    branch: "other",
    text: {
      "en": "Answer Questions",
      "es": "Responder preguntas",
      "pt-br": "Responder perguntas",
      "ru": "Ответить на вопросы",
      "ko": "질문에 답하기",
      "ja": "質問に回答",
      "zh-cn": "回答问题",
      "zh-tw": "回答問題",
    },
  },
  "actionCard.question.form.submit": {
    source: null,
    text: {
      "en": "Answer",
      "es": "Responder",
      "pt-br": "Responder",
      "ru": "Ответить",
      "ko": "답하기",
      "ja": "回答",
      "zh-cn": "回答",
      "zh-tw": "回答",
    },
  },
  "actionCard.question.form.visibility": {
    source: null,
    text: {
      "en": "{agent} and everyone who can read this conversation will see your answers.",
      "es": "{agent} y todas las personas que pueden leer esta conversación verán tus respuestas.",
      "pt-br": "{agent} e todos que podem ler esta conversa verão suas respostas.",
      "ru": "Ваши ответы увидит агент {agent} и все, кто может читать этот чат.",
      "ko": "{agent}와(과) 이 대화를 볼 수 있는 모든 사람이 내 답변을 보게 돼요.",
      "ja": "{agent} と、この会話を読めるすべての人があなたの回答を見られます。",
      "zh-cn": "{agent} 和能看到这段对话的人都会看到你的回答。",
      "zh-tw": "{agent} 和能看到這段對話的人都會看到你的回答。",
    },
  },
  "actionCard.question.for": {
    source: null,
    text: {
      "en": "For",
      "es": "Para",
      "pt-br": "Para",
      "ru": "Для кого",
      "ko": "대상",
      "ja": "宛先",
      "zh-cn": "问",
      "zh-tw": "問",
    },
  },
  "actionCard.question.anyone": {
    source: null,
    text: {
      "en": "Anyone in this channel",
      "es": "Cualquier persona de este canal",
      "pt-br": "Qualquer pessoa neste canal",
      "ru": "Любой участник канала",
      "ko": "이 채널의 누구나",
      "ja": "このチャンネルの誰でも",
      "zh-cn": "频道里的任何人",
      "zh-tw": "頻道裡的任何人",
    },
  },
  "actionCard.question.question": {
    source: null,
    text: {
      "en": "Question",
      "es": "Pregunta",
      "pt-br": "Pergunta",
      "ru": "Вопрос",
      "ko": "질문",
      "ja": "質問",
      "zh-cn": "问题",
      "zh-tw": "問題",
    },
  },
  "actionCard.question.questionN": {
    source: null,
    text: {
      "en": "Question {n}",
      "es": "Pregunta {n}",
      "pt-br": "Pergunta {n}",
      "ru": "Вопрос {n}",
      "ko": "질문 {n}",
      "ja": "質問 {n}",
      "zh-cn": "问题 {n}",
      "zh-tw": "問題 {n}",
    },
  },
  "actionCard.question.answerLabel": {
    source: null,
    text: {
      "en": "Answer",
      "es": "Respuesta",
      "pt-br": "Resposta",
      "ru": "Ответ",
      "ko": "답변",
      "ja": "回答",
      "zh-cn": "回答",
      "zh-tw": "回答",
    },
  },
  "actionCard.question.skipped": {
    source: null,
    text: {
      "en": "No answer",
      "es": "Sin respuesta",
      "pt-br": "Sem resposta",
      "ru": "Без ответа",
      "ko": "답변 없음",
      "ja": "回答なし",
      "zh-cn": "未作答",
      "zh-tw": "未作答",
    },
  },
  "actionCard.question.other": {
    source: null,
    text: {
      "en": "Other…",
      "es": "Otra…",
      "pt-br": "Outra…",
      "ru": "Другое…",
      "ko": "기타…",
      "ja": "その他…",
      "zh-cn": "其他…",
      "zh-tw": "其他…",
    },
  },
  // The client's placeholder for Other… when the agent gave none (the card carries no Raft placeholder: 24 KiB).
  "actionCard.question.otherPlaceholder": {
    source: "actionCard.question.otherPlaceholder",
    text: {
      "en": "Write your answer",
      "es": "Escribe tu respuesta",
      "pt-br": "Escreva sua resposta",
      "ru": "Напишите ответ",
      "ko": "답변을 입력하세요",
      "ja": "回答を入力",
      "zh-cn": "写下你的回答",
      "zh-tw": "寫下你的回答",
    },
  },
  "actionCard.question.ownAnswer": {
    source: null,
    text: {
      "en": "Own answer: {text}",
      "es": "Respuesta propia: {text}",
      "pt-br": "Resposta própria: {text}",
      "ru": "Свой ответ: {text}",
      "ko": "직접 입력: {text}",
      "ja": "自分で入力: {text}",
      "zh-cn": "自己填写：{text}",
      "zh-tw": "自行填寫：{text}",
    },
  },
  "actionCard.question.choicesAndOwnAnswer": {
    source: null,
    text: {
      "en": "{choices}, own answer: {text}",
      "es": "{choices}, respuesta propia: {text}",
      "pt-br": "{choices}, resposta própria: {text}",
      "ru": "{choices}, свой ответ: {text}",
      "ko": "{choices}, 직접 입력: {text}",
      "ja": "{choices}、自分で入力: {text}",
      "zh-cn": "{choices}，自己填写：{text}",
      "zh-tw": "{choices}，自行填寫：{text}",
    },
  },
  // The frame's copy (clients paint it from metadata; the card does not carry it).
  "actionCard.question.page": {
    source: "actionCard.question.page",
    text: {
      "en": "Question {n} of {total}",
      "es": "Pregunta {n} de {total}",
      "pt-br": "Pergunta {n} de {total}",
      "ru": "Вопрос {n} из {total}",
      "ko": "질문 {n}/{total}",
      "ja": "質問 {n}/{total}",
      "zh-cn": "第 {n} 题，共 {total} 题",
      "zh-tw": "第 {n} 題，共 {total} 題",
    },
  },
  "actionCard.question.back": {
    source: "actionCard.question.back",
    text: {
      "en": "Back",
      "es": "Atrás",
      "pt-br": "Voltar",
      "ru": "Назад",
      "ko": "뒤로",
      "ja": "戻る",
      "zh-cn": "上一步",
      "zh-tw": "上一步",
    },
  },
  "actionCard.question.next": {
    source: "actionCard.question.next",
    text: {
      "en": "Next",
      "es": "Siguiente",
      "pt-br": "Próximo",
      "ru": "Далее",
      "ko": "다음",
      "ja": "次へ",
      "zh-cn": "下一步",
      "zh-tw": "下一步",
    },
  },
  "actionCard.question.chooseFirst": {
    source: "actionCard.question.chooseFirst",
    text: {
      "en": "Choose an option first.",
      "es": "Primero elige una opción.",
      "pt-br": "Escolha uma opção primeiro.",
      "ru": "Сначала выберите вариант.",
      "ko": "먼저 옵션을 선택해 주세요.",
      "ja": "先に選択肢を選んでください。",
      "zh-cn": "请先选择一个选项。",
      "zh-tw": "請先選擇一個選項。",
    },
  },
  "actionCard.question.writeFirst": {
    source: "actionCard.question.writeFirst",
    text: {
      "en": "Write your answer first.",
      "es": "Primero escribe tu respuesta.",
      "pt-br": "Escreva sua resposta primeiro.",
      "ru": "Сначала напишите ответ.",
      "ko": "먼저 답변을 입력해 주세요.",
      "ja": "先に回答を入力してください。",
      "zh-cn": "请先写下你的回答。",
      "zh-tw": "請先寫下你的回答。",
    },
  },
  "actionCard.question.submitted": {
    source: "actionCard.question.submitted",
    text: {
      "en": "Submitted",
      "es": "Enviada",
      "pt-br": "Enviada",
      "ru": "Отправлено",
      "ko": "제출됨",
      "ja": "送信済み",
      "zh-cn": "已提交",
      "zh-tw": "已提交",
    },
  },
  "actionCard.question.undo": {
    source: "actionCard.question.undo",
    text: {
      "en": "Undo",
      "es": "Deshacer",
      "pt-br": "Desfazer",
      "ru": "Отменить",
      "ko": "실행 취소",
      "ja": "元に戻す",
      "zh-cn": "撤销",
      "zh-tw": "復原",
    },
  },
  "actionCard.question.answeredBy": {
    source: "actionCard.question.answeredBy",
    text: {
      "en": "Answered by {user}",
      "es": "Respondida por {user}",
      "pt-br": "Respondida por {user}",
      "ru": "Автор ответа: {user}",
      "ko": "{user} 님이 답변함",
      "ja": "{user} が回答",
      "zh-cn": "{user} 已回答",
      "zh-tw": "{user} 已回答",
    },
  },
  "actionCard.question.waiting": {
    source: "actionCard.question.waiting",
    text: {
      "en": "Waiting for {person} to answer.",
      "es": "Esperando la respuesta de {person}.",
      "pt-br": "Aguardando a resposta de {person}.",
      "ru": "Ожидается ответ: {person}.",
      "ko": "{person} 님의 답변을 기다리는 중이에요.",
      "ja": "{person} の回答を待っています。",
      "zh-cn": "等待 {person} 回答。",
      "zh-tw": "等待 {person} 回答。",
    },
  },
  "actionCard.question.notAddressee": {
    source: null,
    text: {
      "en": "This question is for {person}.",
      "es": "Esta pregunta es para {person}.",
      "pt-br": "Esta pergunta é para {person}.",
      "ru": "Этот вопрос адресован: {person}.",
      "ko": "{person} 님에게 묻는 질문이에요.",
      "ja": "この質問は {person} 宛てです。",
      "zh-cn": "这个问题是问 {person} 的。",
      "zh-tw": "這個問題是問 {person} 的。",
    },
  },
  "actionCard.question.expiredLine": {
    source: "actionCard.question.expiredLine",
    text: {
      "en": "{person} didn't answer within {duration}. {agent} was told.",
      "es": "{person} no respondió en {duration}. Se avisó a {agent}.",
      "pt-br": "{person} não respondeu em {duration}. {agent} foi avisado.",
      "ru": "{person}: нет ответа за {duration}. Агент {agent} уведомлён.",
      "ko": "{person} 님이 {duration} 안에 답변하지 않았어요. {agent}에게 알렸어요.",
      "ja": "{person} は {duration} 以内に回答しませんでした。{agent} に伝えました。",
      "zh-cn": "{person} 在 {duration} 内没有回答，已告知 {agent}。",
      "zh-tw": "{person} 在 {duration} 內沒有回答，已告知 {agent}。",
    },
  },
  "actionCard.question.expiredLineAnyone": {
    source: "actionCard.question.expiredLineAnyone",
    text: {
      "en": "Nobody answered within {duration}. {agent} was told.",
      "es": "Nadie respondió en {duration}. Se avisó a {agent}.",
      "pt-br": "Ninguém respondeu em {duration}. {agent} foi avisado.",
      "ru": "За {duration} никто не ответил. Агент {agent} уведомлён.",
      "ko": "{duration} 안에 아무도 답변하지 않았어요. {agent}에게 알렸어요.",
      "ja": "{duration} 以内に誰も回答しませんでした。{agent} に伝えました。",
      "zh-cn": "{duration} 内无人回答，已告知 {agent}。",
      "zh-tw": "{duration} 內無人回答，已告知 {agent}。",
    },
  },
  "actionCard.question.status.withdrawn": {
    source: "actionCard.question.status.withdrawn",
    text: {
      "en": "Withdrawn",
      "es": "Retirada",
      "pt-br": "Retirada",
      "ru": "Отозван",
      "ko": "철회됨",
      "ja": "取り下げ済み",
      "zh-cn": "已撤回",
      "zh-tw": "已撤回",
    },
  },
  "actionCard.question.withdrawnLine.one": {
    source: "actionCard.question.withdrawnLine",
    branch: "one",
    text: {
      "en": "{agent} withdrew this question.",
      "es": "{agent} retiró esta pregunta.",
      "pt-br": "{agent} retirou esta pergunta.",
      "ru": "Агент {agent} отозвал этот вопрос.",
    },
  },
  "actionCard.question.withdrawnLine.other": {
    source: "actionCard.question.withdrawnLine",
    branch: "other",
    text: {
      "en": "{agent} withdrew these questions.",
      "es": "{agent} retiró estas preguntas.",
      "pt-br": "{agent} retirou estas perguntas.",
      "ru": "Агент {agent} отозвал эти вопросы.",
      "ko": "{agent}이(가) 질문을 철회했어요.",
      "ja": "{agent} が質問を取り下げました。",
      "zh-cn": "{agent} 撤回了问题。",
      "zh-tw": "{agent} 撤回了問題。",
    },
  },
  "actionCard.question.status.closed": {
    source: "actionCard.question.status.closed",
    text: {
      "en": "Closed",
      "es": "Cerrada",
      "pt-br": "Fechada",
      "ru": "Закрыт",
      "ko": "닫힘",
      "ja": "クローズ済み",
      "zh-cn": "已关闭",
      "zh-tw": "已關閉",
    },
  },
  "actionCard.question.closedLine": {
    source: "actionCard.question.closedLine",
    text: {
      "en": "{person} closed this question.",
      "es": "{person} cerró esta pregunta.",
      "pt-br": "{person} fechou esta pergunta.",
      "ru": "Вопрос закрыт: {person}.",
      "ko": "{person} 님이 질문을 닫았어요.",
      "ja": "{person} が質問をクローズしました。",
      "zh-cn": "{person} 关闭了问题。",
      "zh-tw": "{person} 關閉了問題。",
    },
  },
  "actionCard.question.showAll": {
    source: null,
    text: {
      "en": "Show All ({n})",
      "es": "Mostrar todo ({n})",
      "pt-br": "Mostrar tudo ({n})",
      "ru": "Показать все ({n})",
      "ko": "모두 보기 ({n})",
      "ja": "すべて表示（{n}）",
      "zh-cn": "显示全部（{n}）",
      "zh-tw": "顯示全部（{n}）",
    },
  },
  "actionCard.question.showLess": {
    source: null,
    text: {
      "en": "Show Less",
      "es": "Mostrar menos",
      "pt-br": "Mostrar menos",
      "ru": "Свернуть",
      "ko": "간단히 보기",
      "ja": "表示を減らす",
      "zh-cn": "收起",
      "zh-tw": "收起",
    },
  },
} as const satisfies Record<ActionCardMessageKey, ActionCardMessageEntry>;
/** A key split out of a web plural: `actionCard.x` for `actionCard.x.one` / `actionCard.x.other`. */
export type ActionCardPluralMessageKey = {
  [K in ActionCardMessageKey]: K extends `${infer Base}.other` ? (typeof ACTION_CARD_MESSAGES)[K] extends { branch: string } ? Base : never : never;
}[ActionCardMessageKey];

const entryOf = (key: string): ActionCardMessageEntry | undefined =>
  Object.hasOwn(ACTION_CARD_MESSAGES, key) ? (ACTION_CARD_MESSAGES as Record<string, ActionCardMessageEntry>)[key] : undefined;

const copyParams = (params?: Record<string, ActionCardSpecMsgParam>) =>
  params ? { params: Object.fromEntries(Object.entries(params).map(([name, value]) => [name, typeof value === "object" ? { ...value } : value])) } : {};

/** A Msg with every locale the table has for `key`. Params are data: the client fills them in as plain text. */
export function actionCardMsg(key: ActionCardMessageKey, params?: Record<string, ActionCardSpecMsgParam>): ActionCardSpecMsg {
  const entry: ActionCardMessageEntry = ACTION_CARD_MESSAGES[key];
  return { key, text: { ...entry.text }, ...copyParams(params) };
}

/**
 * A Msg for copy the web writes as an ICU plural on `countParam`: each locale
 * gets the branch its own plural rules pick for `count` (Intl.PluralRules,
 * as formatjs), else its `other`. The key names the branch English picks.
 */
export function actionCardPluralMsg(
  base: ActionCardPluralMessageKey,
  countParam: string,
  count: number,
  params: Record<string, ActionCardSpecMsgParam> = {},
): ActionCardSpecMsg {
  const branchKey = (locale: DisplayLocale) => {
    const own = `${base}.${new Intl.PluralRules(DISPLAY_LOCALE_INFO[locale].tag).select(count)}`;
    return entryOf(own) ? own : `${base}.other`;
  };
  const text: Record<string, string> = {};
  for (const locale of DISPLAY_LOCALES) {
    const own = entryOf(branchKey(locale))?.text[locale];
    const template = own ?? entryOf(`${base}.other`)?.text[locale];
    if (template !== undefined) text[locale] = template;
  }
  return { key: branchKey("en"), text: text as ActionCardSpecMsg["text"], ...copyParams({ ...params, [countParam]: count }) };
}
