// The copy of Raft's generic system notices (systemNotice.ts), with a template
// per display locale. A notice's row carries its translations (its lines are
// Msgs), so this table is the only place their words come from: the server
// builds every line through systemNoticeLine, never from free text, and the
// row's English `content` is these templates' English with the params filled
// in (systemNoticeEnglishContent). Server-only copy, with no web catalog id:
// it is translated here, and a locale an entry lacks shows English.
//
// Keys are `systemNotice.<area>.<what>`. A value someone else named (a
// computer, a code, a support ref) is a string param; a person, agent or
// channel is an entity reference; a length of time is a duration param, so
// the client words it. Wording that differs by a fact (a move to a computer
// or to the cloud, with or without a duration) is one key per variant, never
// a phrase passed as a param: a param is shown as it is, in every language.

import type { DisplayLocale } from "./displayLocales";
import type { SystemNoticeLine, SystemNoticeMsgParam } from "./systemNotice";

export interface SystemNoticeMessageEntry {
  text: { en: string } & { [L in Exclude<DisplayLocale, "en">]?: string };
}

export const SYSTEM_NOTICE_MESSAGES = {
  // -------------------------------------------------------------------------
  // An agent migration's end, told to the person who started it, in their DM
  // with the agent (server agentMigrationStarterNotice.ts). Params: agent (an
  // agent reference), source and target (computer names), duration.
  "systemNotice.migration.completed.toComputer": {
    text: {
      "en": "Migration completed: {agent} moved from {source} to {target}.",
      "es": "Migración completada: {agent} se trasladó de {source} a {target}.",
      "pt-br": "Migração concluída: {agent} foi movido de {source} para {target}.",
      "ru": "Перенос завершён: {agent} перенесён с {source} на {target}.",
      "ko": "이전 완료: {agent}이(가) {source}에서 {target}(으)로 이동했어요.",
      "ja": "移行完了：{agent} を {source} から {target} に移行しました。",
      "zh-cn": "迁移完成：{agent} 已从 {source} 迁移到 {target}。",
      "zh-tw": "遷移完成：{agent} 已從 {source} 遷移到 {target}。",
    },
  },
  "systemNotice.migration.completed.toComputerIn": {
    text: {
      "en": "Migration completed: {agent} moved from {source} to {target} in {duration}.",
      "es": "Migración completada: {agent} se trasladó de {source} a {target} en {duration}.",
      "pt-br": "Migração concluída: {agent} foi movido de {source} para {target} em {duration}.",
      "ru": "Перенос завершён: {agent} перенесён с {source} на {target} за {duration}.",
      "ko": "이전 완료: {agent}이(가) {source}에서 {target}(으)로 이동했어요. 소요 시간: {duration}.",
      "ja": "移行完了：{agent} を {source} から {target} に移行しました（所要時間：{duration}）。",
      "zh-cn": "迁移完成：{agent} 已从 {source} 迁移到 {target}，用时 {duration}。",
      "zh-tw": "遷移完成：{agent} 已從 {source} 遷移到 {target}，耗時 {duration}。",
    },
  },
  "systemNotice.migration.completed.toCloud": {
    text: {
      "en": "Migration completed: {agent} moved from {source} to the cloud.",
      "es": "Migración completada: {agent} se trasladó de {source} a la nube.",
      "pt-br": "Migração concluída: {agent} foi movido de {source} para a nuvem.",
      "ru": "Перенос завершён: {agent} перенесён с {source} в облако.",
      "ko": "이전 완료: {agent}이(가) {source}에서 클라우드로 이동했어요.",
      "ja": "移行完了：{agent} を {source} からクラウドに移行しました。",
      "zh-cn": "迁移完成：{agent} 已从 {source} 迁移到云端。",
      "zh-tw": "遷移完成：{agent} 已從 {source} 遷移到雲端。",
    },
  },
  "systemNotice.migration.completed.toCloudIn": {
    text: {
      "en": "Migration completed: {agent} moved from {source} to the cloud in {duration}.",
      "es": "Migración completada: {agent} se trasladó de {source} a la nube en {duration}.",
      "pt-br": "Migração concluída: {agent} foi movido de {source} para a nuvem em {duration}.",
      "ru": "Перенос завершён: {agent} перенесён с {source} в облако за {duration}.",
      "ko": "이전 완료: {agent}이(가) {source}에서 클라우드로 이동했어요. 소요 시간: {duration}.",
      "ja": "移行完了：{agent} を {source} からクラウドに移行しました（所要時間：{duration}）。",
      "zh-cn": "迁移完成：{agent} 已从 {source} 迁移到云端，用时 {duration}。",
      "zh-tw": "遷移完成：{agent} 已從 {source} 遷移到雲端，耗時 {duration}。",
    },
  },
  "systemNotice.migration.canceled.toComputer": {
    text: {
      "en": "Migration canceled: {agent}'s move from {source} to {target} was canceled.",
      "es": "Migración cancelada: el traslado de {agent} de {source} a {target} se canceló.",
      "pt-br": "Migração cancelada: a migração de {agent} de {source} para {target} foi cancelada.",
      "ru": "Перенос отменён: перенос {agent} с {source} на {target} отменён.",
      "ko": "이전 취소: {agent}의 {source}에서 {target}(으)로의 이전이 취소됐어요.",
      "ja": "移行キャンセル：{agent} の {source} から {target} への移行はキャンセルされました。",
      "zh-cn": "迁移已取消：{agent} 从 {source} 到 {target} 的迁移被取消。",
      "zh-tw": "遷移已取消：{agent} 從 {source} 到 {target} 的遷移已被取消。",
    },
  },
  "systemNotice.migration.canceled.toComputerAfter": {
    text: {
      "en": "Migration canceled: {agent}'s move from {source} to {target} was canceled after {duration}.",
      "es": "Migración cancelada: el traslado de {agent} de {source} a {target} se canceló después de {duration}.",
      "pt-br": "Migração cancelada: a migração de {agent} de {source} para {target} foi cancelada após {duration}.",
      "ru": "Перенос отменён: перенос {agent} с {source} на {target} отменён через {duration}.",
      "ko": "이전 취소: {agent}의 {source}에서 {target}(으)로의 이전이 {duration} 만에 취소됐어요.",
      "ja": "移行キャンセル：{agent} の {source} から {target} への移行は {duration} 後にキャンセルされました。",
      "zh-cn": "迁移已取消：{agent} 从 {source} 到 {target} 的迁移在 {duration} 后被取消。",
      "zh-tw": "遷移已取消：{agent} 從 {source} 到 {target} 的遷移在 {duration} 後被取消。",
    },
  },
  "systemNotice.migration.canceled.toCloud": {
    text: {
      "en": "Migration canceled: {agent}'s move from {source} to the cloud was canceled.",
      "es": "Migración cancelada: el traslado de {agent} de {source} a la nube se canceló.",
      "pt-br": "Migração cancelada: a migração de {agent} de {source} para a nuvem foi cancelada.",
      "ru": "Перенос отменён: перенос {agent} с {source} в облако отменён.",
      "ko": "이전 취소: {agent}의 {source}에서 클라우드로의 이전이 취소됐어요.",
      "ja": "移行キャンセル：{agent} の {source} からクラウドへの移行はキャンセルされました。",
      "zh-cn": "迁移已取消：{agent} 从 {source} 到云端的迁移被取消。",
      "zh-tw": "遷移已取消：{agent} 從 {source} 到雲端的遷移已被取消。",
    },
  },
  "systemNotice.migration.canceled.toCloudAfter": {
    text: {
      "en": "Migration canceled: {agent}'s move from {source} to the cloud was canceled after {duration}.",
      "es": "Migración cancelada: el traslado de {agent} de {source} a la nube se canceló después de {duration}.",
      "pt-br": "Migração cancelada: a migração de {agent} de {source} para a nuvem foi cancelada após {duration}.",
      "ru": "Перенос отменён: перенос {agent} с {source} в облако отменён через {duration}.",
      "ko": "이전 취소: {agent}의 {source}에서 클라우드로의 이전이 {duration} 만에 취소됐어요.",
      "ja": "移行キャンセル：{agent} の {source} からクラウドへの移行は {duration} 後にキャンセルされました。",
      "zh-cn": "迁移已取消：{agent} 从 {source} 到云端的迁移在 {duration} 后被取消。",
      "zh-tw": "遷移已取消：{agent} 從 {source} 到雲端的遷移在 {duration} 後被取消。",
    },
  },
  "systemNotice.migration.failed.toComputer.stillOnSource": {
    text: {
      "en": "Migration failed: {agent}'s move from {source} to {target} did not complete. It is still on {source}.",
      "es": "La migración falló: el traslado de {agent} de {source} a {target} no se completó. Sigue en {source}.",
      "pt-br": "A migração falhou: a migração de {agent} de {source} para {target} não foi concluída. Ele continua em {source}.",
      "ru": "Перенос не удался: перенос {agent} с {source} на {target} не завершён. Агент по-прежнему на {source}.",
      "ko": "이전 실패: {agent}의 {source}에서 {target}(으)로의 이전이 완료되지 않았어요. 여전히 {source}에 있어요.",
      "ja": "移行失敗：{agent} の {source} から {target} への移行は完了しませんでした。まだ {source} 上にあります。",
      "zh-cn": "迁移失败：{agent} 从 {source} 到 {target} 的迁移没有完成。它仍在 {source} 上。",
      "zh-tw": "遷移失敗：{agent} 從 {source} 到 {target} 的遷移沒有完成。它仍在 {source} 上。",
    },
  },
  "systemNotice.migration.failed.toComputer.nowOnTarget": {
    text: {
      "en": "Migration failed: {agent}'s move from {source} to {target} did not complete. Its workspace is now on {target}.",
      "es": "La migración falló: el traslado de {agent} de {source} a {target} no se completó. Su espacio de trabajo ahora está en {target}.",
      "pt-br": "A migração falhou: a migração de {agent} de {source} para {target} não foi concluída. O workspace dele agora está em {target}.",
      "ru": "Перенос не удался: перенос {agent} с {source} на {target} не завершён. Его рабочая папка теперь на {target}.",
      "ko": "이전 실패: {agent}의 {source}에서 {target}(으)로의 이전이 완료되지 않았어요. 작업 공간은 이제 {target}에 있어요.",
      "ja": "移行失敗：{agent} の {source} から {target} への移行は完了しませんでした。ワークスペースは現在 {target} 上にあります。",
      "zh-cn": "迁移失败：{agent} 从 {source} 到 {target} 的迁移没有完成。它的工作区现在在 {target} 上。",
      "zh-tw": "遷移失敗：{agent} 從 {source} 到 {target} 的遷移沒有完成。它的工作區現在在 {target} 上。",
    },
  },
  "systemNotice.migration.failed.toCloud.stillOnSource": {
    text: {
      "en": "Migration failed: {agent}'s move from {source} to the cloud did not complete. It is still on {source}.",
      "es": "La migración falló: el traslado de {agent} de {source} a la nube no se completó. Sigue en {source}.",
      "pt-br": "A migração falhou: a migração de {agent} de {source} para a nuvem não foi concluída. Ele continua em {source}.",
      "ru": "Перенос не удался: перенос {agent} с {source} в облако не завершён. Агент по-прежнему на {source}.",
      "ko": "이전 실패: {agent}의 {source}에서 클라우드로의 이전이 완료되지 않았어요. 여전히 {source}에 있어요.",
      "ja": "移行失敗：{agent} の {source} からクラウドへの移行は完了しませんでした。まだ {source} 上にあります。",
      "zh-cn": "迁移失败：{agent} 从 {source} 到云端的迁移没有完成。它仍在 {source} 上。",
      "zh-tw": "遷移失敗：{agent} 從 {source} 到雲端的遷移沒有完成。它仍在 {source} 上。",
    },
  },
  "systemNotice.migration.failed.toCloud.nowOnTarget": {
    text: {
      "en": "Migration failed: {agent}'s move from {source} to the cloud did not complete. Its workspace is now in the cloud.",
      "es": "La migración falló: el traslado de {agent} de {source} a la nube no se completó. Su espacio de trabajo ahora está en la nube.",
      "pt-br": "A migração falhou: a migração de {agent} de {source} para a nuvem não foi concluída. O workspace dele agora está na nuvem.",
      "ru": "Перенос не удался: перенос {agent} с {source} в облако не завершён. Его рабочая папка теперь в облаке.",
      "ko": "이전 실패: {agent}의 {source}에서 클라우드로의 이전이 완료되지 않았어요. 작업 공간은 이제 클라우드에 있어요.",
      "ja": "移行失敗：{agent} の {source} からクラウドへの移行は完了しませんでした。ワークスペースは現在クラウド上にあります。",
      "zh-cn": "迁移失败：{agent} 从 {source} 到云端的迁移没有完成。它的工作区现在在云端。",
      "zh-tw": "遷移失敗：{agent} 從 {source} 到雲端的遷移沒有完成。它的工作區現在在雲端。",
    },
  },
  // Why a migration failed (agentMigrationStarterFailureReason). Param: code
  // (the stored failure code, shown for support).
  "systemNotice.migration.failureReason.overLimit": {
    text: {
      "en": "Reason: the workspace is over the migration limit ({code}).",
      "es": "Motivo: el espacio de trabajo supera el límite de migración ({code}).",
      "pt-br": "Motivo: o workspace passou do limite de migração ({code}).",
      "ru": "Причина: рабочая папка превышает лимит переноса ({code}).",
      "ko": "사유: 작업 공간이 이전 한도를 넘었어요 ({code}).",
      "ja": "理由：ワークスペースが移行の上限を超えています（{code}）。",
      "zh-cn": "原因：工作区超过了迁移上限（{code}）。",
      "zh-tw": "原因：工作區超過了遷移上限（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.targetDiskFull": {
    text: {
      "en": "Reason: the target computer does not have enough free disk space ({code}).",
      "es": "Motivo: la computadora de destino no tiene suficiente espacio libre en disco ({code}).",
      "pt-br": "Motivo: o computador de destino não tem espaço livre em disco suficiente ({code}).",
      "ru": "Причина: на целевом компьютере недостаточно свободного места на диске ({code}).",
      "ko": "사유: 대상 컴퓨터의 디스크 여유 공간이 부족해요 ({code}).",
      "ja": "理由：移行先コンピューターの空きディスク容量が不足しています（{code}）。",
      "zh-cn": "原因：目标电脑的可用磁盘空间不足（{code}）。",
      "zh-tw": "原因：目標電腦的可用磁碟空間不足（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.diskFullDuringMove": {
    text: {
      "en": "Reason: a computer ran out of disk space during the move ({code}).",
      "es": "Motivo: una computadora se quedó sin espacio en disco durante el traslado ({code}).",
      "pt-br": "Motivo: um computador ficou sem espaço em disco durante a migração ({code}).",
      "ru": "Причина: во время переноса на компьютере закончилось место на диске ({code}).",
      "ko": "사유: 이전 중에 컴퓨터의 디스크 공간이 부족해졌어요 ({code}).",
      "ja": "理由：移行中にコンピューターのディスク容量が不足しました（{code}）。",
      "zh-cn": "原因：迁移过程中电脑磁盘空间不足（{code}）。",
      "zh-tw": "原因：遷移過程中電腦磁碟空間不足（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.transferInterrupted": {
    text: {
      "en": "Reason: the transfer was interrupted ({code}).",
      "es": "Motivo: la transferencia se interrumpió ({code}).",
      "pt-br": "Motivo: a transferência foi interrompida ({code}).",
      "ru": "Причина: передача прервалась ({code}).",
      "ko": "사유: 전송이 중단됐어요 ({code}).",
      "ja": "理由：転送が中断されました（{code}）。",
      "zh-cn": "原因：传输中断（{code}）。",
      "zh-tw": "原因：傳輸中斷（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.storageUnreachable": {
    text: {
      "en": "Reason: a computer could not reach Raft's storage ({code}).",
      "es": "Motivo: una computadora no pudo conectarse al almacenamiento de Raft ({code}).",
      "pt-br": "Motivo: um computador não conseguiu acessar o armazenamento do Raft ({code}).",
      "ru": "Причина: компьютер не смог подключиться к хранилищу Raft ({code}).",
      "ko": "사유: 컴퓨터가 Raft 저장소에 연결하지 못했어요 ({code}).",
      "ja": "理由：コンピューターが Raft のストレージに接続できませんでした（{code}）。",
      "zh-cn": "原因：电脑无法连接 Raft 的存储（{code}）。",
      "zh-tw": "原因：電腦無法連線至 Raft 的儲存空間（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.keyPathUnreadable": {
    text: {
      "en": "Reason: the source computer could not read MEMORY.md, notes/ or the workspace ({code}).",
      "es": "Motivo: la computadora de origen no pudo leer MEMORY.md, notes/ o el espacio de trabajo ({code}).",
      "pt-br": "Motivo: o computador de origem não conseguiu ler MEMORY.md, notes/ ou o workspace ({code}).",
      "ru": "Причина: исходный компьютер не смог прочитать MEMORY.md, notes/ или рабочую папку ({code}).",
      "ko": "사유: 원본 컴퓨터가 MEMORY.md, notes/ 또는 작업 공간을 읽지 못했어요 ({code}).",
      "ja": "理由：移行元コンピューターが MEMORY.md、notes/ またはワークスペースを読み取れませんでした（{code}）。",
      "zh-cn": "原因：源电脑无法读取 MEMORY.md、notes/ 或工作区（{code}）。",
      "zh-tw": "原因：來源電腦無法讀取 MEMORY.md、notes/ 或工作區（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.digestMismatch": {
    text: {
      "en": "Reason: the transferred data did not check out ({code}).",
      "es": "Motivo: los datos transferidos no pasaron la verificación ({code}).",
      "pt-br": "Motivo: os dados transferidos não passaram na verificação ({code}).",
      "ru": "Причина: переданные данные не прошли проверку ({code}).",
      "ko": "사유: 전송된 데이터 검증에 실패했어요 ({code}).",
      "ja": "理由：転送データの検証に失敗しました（{code}）。",
      "zh-cn": "原因：传输的数据校验失败（{code}）。",
      "zh-tw": "原因：傳輸的資料校驗失敗（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.leaseExpired": {
    text: {
      "en": "Reason: the move ran out of time ({code}).",
      "es": "Motivo: el traslado se quedó sin tiempo ({code}).",
      "pt-br": "Motivo: a migração excedeu o tempo limite ({code}).",
      "ru": "Причина: время переноса истекло ({code}).",
      "ko": "사유: 이전 시간이 초과됐어요 ({code}).",
      "ja": "理由：移行がタイムアウトしました（{code}）。",
      "zh-cn": "原因：迁移超时（{code}）。",
      "zh-tw": "原因：遷移逾時（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.computerOwnerDeleted": {
    text: {
      "en": "Reason: a computer's owner deleted their account ({code}).",
      "es": "Motivo: el propietario de una computadora eliminó su cuenta ({code}).",
      "pt-br": "Motivo: o dono de um computador excluiu a conta ({code}).",
      "ru": "Причина: владелец компьютера удалил свой аккаунт ({code}).",
      "ko": "사유: 컴퓨터 소유자가 계정을 삭제했어요 ({code}).",
      "ja": "理由：コンピューターの所有者がアカウントを削除しました（{code}）。",
      "zh-cn": "原因：电脑的主人删除了账号（{code}）。",
      "zh-tw": "原因：電腦的擁有者刪除了帳號（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.targetDetached": {
    text: {
      "en": "Reason: the target computer was detached ({code}).",
      "es": "Motivo: la computadora de destino se quitó ({code}).",
      "pt-br": "Motivo: o computador de destino foi removido ({code}).",
      "ru": "Причина: целевой компьютер был отключён ({code}).",
      "ko": "사유: 대상 컴퓨터가 분리됐어요 ({code}).",
      "ja": "理由：移行先コンピューターが切り離されました（{code}）。",
      "zh-cn": "原因：目标电脑已被移除（{code}）。",
      "zh-tw": "原因：目標電腦已被移除（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.autoStartFailed": {
    text: {
      "en": "Reason: the agent could not start on the target computer ({code}).",
      "es": "Motivo: el agente no pudo iniciarse en la computadora de destino ({code}).",
      "pt-br": "Motivo: o agente não conseguiu iniciar no computador de destino ({code}).",
      "ru": "Причина: агент не смог запуститься на целевом компьютере ({code}).",
      "ko": "사유: 에이전트가 대상 컴퓨터에서 시작하지 못했어요 ({code}).",
      "ja": "理由：エージェントが移行先コンピューターで起動できませんでした（{code}）。",
      "zh-cn": "原因：agent 无法在目标电脑上启动（{code}）。",
      "zh-tw": "原因：agent 無法在目標電腦上啟動（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.hostedNotCreated": {
    text: {
      "en": "Reason: the cloud agent could not be created ({code}).",
      "es": "Motivo: no se pudo crear el agente en la nube ({code}).",
      "pt-br": "Motivo: não foi possível criar o agente na nuvem ({code}).",
      "ru": "Причина: не удалось создать облачного агента ({code}).",
      "ko": "사유: 클라우드 에이전트를 만들지 못했어요 ({code}).",
      "ja": "理由：クラウドエージェントを作成できませんでした（{code}）。",
      "zh-cn": "原因：无法创建云端 agent（{code}）。",
      "zh-tw": "原因：無法建立雲端 agent（{code}）。",
    },
  },
  "systemNotice.migration.failureReason.unknown": {
    text: {
      "en": "Reason: {code}.",
      "es": "Motivo: {code}.",
      "pt-br": "Motivo: {code}.",
      "ru": "Причина: {code}.",
      "ko": "사유: {code}.",
      "ja": "理由：{code}。",
      "zh-cn": "原因：{code}。",
      "zh-tw": "原因：{code}。",
    },
  },
  "systemNotice.migration.ownRetryFailed": {
    text: {
      "en": "This was the agent's own retry; it can't retry again, so start the next migration yourself.",
      "es": "Este fue el reintento del propio agente; no puede volver a intentarlo, así que inicia tú la próxima migración.",
      "pt-br": "Esta foi a nova tentativa do próprio agente; ele não pode tentar de novo, então inicie você a próxima migração.",
      "ru": "Это была собственная повторная попытка агента; повторить ещё раз он не может, поэтому запустите следующий перенос сами.",
      "ko": "에이전트가 직접 다시 시도한 이전이었어요. 더 이상 다시 시도할 수 없으니 다음 이전은 직접 시작해 주세요.",
      "ja": "これはエージェント自身による再試行でした。これ以上再試行できないため、次の移行はご自身で開始してください。",
      "zh-cn": "这是 agent 自己的重试，它不能再重试了，请你重新发起迁移。",
      "zh-tw": "這是 agent 自己的重試，它不能再重試了，請你重新發起遷移。",
    },
  },
  // Param: ref (the migration's support ref, unique per migration).
  "systemNotice.migration.supportRef": {
    text: {
      "en": "Migration support ref: {ref}",
      "es": "Referencia de soporte de la migración: {ref}",
      "pt-br": "Referência de suporte da migração: {ref}",
      "ru": "Идентификатор переноса для поддержки: {ref}",
      "ko": "이전 지원 참조 번호: {ref}",
      "ja": "移行サポート番号：{ref}",
      "zh-cn": "迁移支持编号：{ref}",
      "zh-tw": "遷移支援編號：{ref}",
    },
  },
} as const satisfies Record<string, SystemNoticeMessageEntry>;

export type SystemNoticeMessageKey = keyof typeof SYSTEM_NOTICE_MESSAGES;

/** The placeholders of a template, by name. */
type PlaceholdersOf<T extends string> = T extends `${string}{${infer Name}}${infer Rest}` ? Name | PlaceholdersOf<Rest> : never;
/** The params a key's English template names (every locale names the same ones; the table test checks it). */
export type SystemNoticeParamsOf<K extends SystemNoticeMessageKey> = Record<PlaceholdersOf<(typeof SYSTEM_NOTICE_MESSAGES)[K]["text"]["en"]>, SystemNoticeMsgParam>;

/** A line with every locale the table has for `key`, and exactly the params its templates name. */
export function systemNoticeLine<K extends SystemNoticeMessageKey>(key: K, ...[params]: keyof SystemNoticeParamsOf<K> extends never ? [] : [SystemNoticeParamsOf<K>]): SystemNoticeLine {
  const entry: SystemNoticeMessageEntry = SYSTEM_NOTICE_MESSAGES[key];
  const copied = params
    ? Object.fromEntries(Object.entries(params as Record<string, SystemNoticeMsgParam>).map(([name, value]) => [name, typeof value === "object" ? { ...value } : value]))
    : undefined;
  return { key, text: { ...entry.text }, ...(copied ? { params: copied } : {}) };
}
