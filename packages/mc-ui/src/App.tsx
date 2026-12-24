import { useRef, useState } from "react";
import { createMatch as createLocalMatch, toAudienceDisplay, type MatchSetup } from "@don-oogiri/engine";
import { AudienceLink } from "./AudienceLink.js";
import { createMatch } from "./api.js";
import { ConnectionSettings } from "./ConnectionSettings.js";
import { MarkerBar } from "./MarkerBar.js";
import { MatchControls } from "./MatchControls.js";
import { MatchTimer } from "./MatchTimer.js";
import { OpsPanel } from "./OpsPanel.js";
import { openProjectionWindow } from "./projectionWindow.js";
import {
  clearStoredMatchId,
  mcKey,
  readMcToken,
  storeMcToken,
  resolveAudienceBaseUrl,
  resolveMatchId,
  resolveServerUrl,
  setAudienceBaseUrl,
  setServerUrl,
  setStoredMatchId,
} from "./settings.js";
import { SetupForm } from "./SetupForm.js";
import { TopicListView, TopicWarnings } from "./TopicList.js";
import type { PasteAction, PasteResult } from "./rosterPaste.js";
import {
  appendTopics, createTopicSuccess, EMPTY_TOPIC_LIST, isCreated, restore,
  type TopicId, type TopicListData, type TopicLoadError, type TopicPick,
} from "./topicList.js";
import { readTopicList, writeTopicList } from "./topicStorage.js";
import { useLocalMatch } from "./useLocalMatch.js";

export function App() {
  const [serverUrl, setServerUrlState] = useState<string | null>(() => resolveServerUrl());
  const [audienceBaseUrl, setAudienceBaseUrlState] = useState<string | null>(() =>
    resolveAudienceBaseUrl(),
  );
  const [showSettings, setShowSettings] = useState(false);
  const [matchId, setMatchId] = useState<string | null>(() => resolveMatchId());
  const [isCreating, setIsCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  /** trueの間は既存セッション(matchId)を保持したまま次の試合のSetupFormを表示する。 */
  const [isSettingUpNewMatch, setIsSettingUpNewMatch] = useState(false);
  const [created, setCreated] = useState<{ key: string; token: string } | null>(null);
  // お題リストは保存先から1回だけ読む。読めないときは元の値を書き換えず、手入力だけで使う。
  const [topicInit] = useState(() => readTopicList());
  const topicLoadError: TopicLoadError = topicInit.kind === "ok" ? null : topicInit.kind;
  const topicsRef = useRef<TopicListData>(topicInit.kind === "ok" ? topicInit.data : EMPTY_TOPIC_LIST);
  const [topics, setTopics] = useState<TopicListData>(topicsRef.current);
  const [topicSaveWarning, setTopicSaveWarning] = useState(false);
  const key = serverUrl && matchId ? mcKey(serverUrl, matchId) : null;
  const stored = key && readMcToken(key);
  const mcToken = created?.key === key ? created.token : stored;
  const { controller, clock, status, error, denied, waiting, setPending } = useLocalMatch(
    serverUrl ?? "", serverUrl ? matchId : null, mcToken,
  );
  const { state, room, dispatch: sendEvent } = controller;
  const lastError = controller.lastError ?? error;
  const authorized = !!mcToken && !denied;
  const canOperate = authorized && !!state;
  const roomReady = authorized && status === "open" && !!room;
  const rebuilding = matchId && authorized && !state && !waiting;
  const showSetupForm = !matchId || rebuilding || (isSettingUpNewMatch && canOperate);

  function updateTopics(next: TopicListData) {
    topicsRef.current = next;
    setTopics(next);
  }

  function saveTopics(next: TopicListData) {
    setTopicSaveWarning(!writeTopicList(next));
  }

  function handleAppendTopics(action: PasteAction): PasteResult {
    if (topicLoadError) return "rejected";
    return appendTopics(topicsRef.current, action, updateTopics, saveTopics);
  }

  function handleRestoreTopic(id: TopicId) {
    if (topicLoadError) return;
    const next = restore(topicsRef.current, id);
    if (next === topicsRef.current) return;
    updateTopics(next);
    saveTopics(next);
  }

  function topicSuccess(pick: TopicPick | null, sentTopic: string) {
    return createTopicSuccess(
      topicLoadError ? null : pick, sentTopic, () => topicsRef.current, updateTopics, saveTopics,
    );
  }

  function handleSaveSettings(newServerUrl: string, newAudienceBaseUrl: string) {
    setServerUrl(newServerUrl);
    setAudienceBaseUrl(newAudienceBaseUrl);
    setServerUrlState(newServerUrl);
    setAudienceBaseUrlState(newAudienceBaseUrl);
    setShowSettings(false);
  }

  async function handleCreate(req: MatchSetup, pick: TopicPick | null) {
    if (!serverUrl || !audienceBaseUrl) return;
    setIsCreating(true);
    setCreateError(null);
    try {
      const local = createLocalMatch(req.config, req.red, req.blue, req.topic);
      const res = await createMatch(serverUrl, { display: toAudienceDisplay(local) });
      const newKey = mcKey(serverUrl, res.matchId);
      storeMcToken(newKey, res.mcToken);
      setCreated({ key: newKey, token: res.mcToken });
      const success = topicSuccess(pick, req.topic);
      // 使用済みの印は、MC が試合状態を採用できた時点（useLocalMatch の adopt 後）で付ける。
      setPending({ baseUrl: serverUrl, matchId: res.matchId, state: local, onAdopted: () => success(local.topic) });
      setMatchId(res.matchId);
      setStoredMatchId(res.matchId);
      // 試合作成のたびに毎回手動で開かせるのは運用上の手間なので、既定で自動的に開く
      // （プロジェクター出力ウィンドウを閉じてしまった場合の再オープン用に手動ボタンも残す）。
      void openProjectionWindow({ matchId: res.matchId, serverUrl, audienceBaseUrl });
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : "unknown error");
    } finally {
      setIsCreating(false);
    }
  }

  function handleOpenProjection() {
    if (!serverUrl || !audienceBaseUrl || !matchId) return;
    void openProjectionWindow({ matchId, serverUrl, audienceBaseUrl });
  }

  /**
   * 既存セッション(matchId/DOルーム/QRコード)は維持したまま、次の試合のチーム・お題を
   * 入力し直すSetupFormを開く。1イベント内で複数試合をこなす運用で、毎回QRを読ませ直す
   * 手間を避けるための導線（新しいDOは作らない）。
   */
  function handleStartNewMatch() {
    setIsSettingUpNewMatch(true);
  }

  function handleSetupSubmit(req: MatchSetup, pick: TopicPick | null) {
    setCreateError(null);
    if (!matchId) {
      void handleCreate(req, pick);
    } else if (canOperate) {
      const prev = controller.state;
      sendEvent({ type: "NEW_MATCH", ...req });
      if (isCreated(prev, controller.state, controller.lastError, req.topic) && controller.state) {
        topicSuccess(pick, req.topic)(controller.state.topic);
      }
      if (!controller.lastError) setIsSettingUpNewMatch(false);
    } else if (roomReady) {
      try {
        const prev = controller.state;
        controller.create(req);
        if (isCreated(prev, controller.state, controller.lastError, req.topic) && controller.state) {
          topicSuccess(pick, req.topic)(controller.state.topic);
        }
      } catch (err) {
        setCreateError(err instanceof Error ? err.message : "試合を作り直せませんでした");
      }
    }
  }

  /**
   * セッション(matchId/QRコード)そのものを破棄し、次に作る試合から新しいQRコードに切り替える。
   * 通常の「次の試合」はhandleStartNewMatchで同一セッションのまま進めるため、この操作は
   * イベントを跨ぐ・QRを配り直す等、意図的にセッションを切り替えたい場合だけに使う。
   */
  function handleAbandonSession() {
    if (
      !confirm(
        "現在のセッション(QRコード)を破棄して、新しいセッションを開始しますか？\n観客には新しいQRコードを読み直してもらう必要があります。",
      )
    ) {
      return;
    }
    if (key) storeMcToken(key, null);
    if (created) storeMcToken(created.key, null);
    setCreated(null);
    setPending(null);
    setCreateError(null);
    clearStoredMatchId();
    setMatchId(null);
    setIsSettingUpNewMatch(false);
  }

  if (!serverUrl || !audienceBaseUrl || showSettings) {
    return (
      <main className="app">
        <h1>ドン大喜利 MC操作卓</h1>
        <ConnectionSettings
          initialServerUrl={serverUrl ?? ""}
          initialAudienceBaseUrl={audienceBaseUrl ?? ""}
          onSave={handleSaveSettings}
          onCancel={serverUrl && audienceBaseUrl ? () => setShowSettings(false) : undefined}
        />
      </main>
    );
  }

  return (
    <main className="app">
      <header className="app-header">
        <h1>ドン大喜利 MC操作卓</h1>
        <div className="app-header__row">
          <span>接続先: {serverUrl}</span>
          <div className="app-header__actions">
            <button onClick={() => setShowSettings(true)}>接続設定を変更</button>
          </div>
        </div>
        {matchId && (
          <div className="app-header__row">
            <span>
              接続: {status} / matchId: {matchId}
            </span>
            <div className="app-header__actions">
              {!showSetupForm && canOperate && (
                <button onClick={handleStartNewMatch}>次の試合を作る</button>
              )}
              <button onClick={handleOpenProjection}>投影画面を開く</button>
              <button className="button-danger" onClick={handleAbandonSession}>
                セッションを破棄して新規開始
              </button>
            </div>
          </div>
        )}
      </header>

      {rebuilding && (
        <p>
          試合の進行は保存されません。再起動・再読み込みで進行は消えます。チーム・お題を入力して試合を作り直してください（QRコードはそのまま使えます）。
          進行中だった題は作成時に使用済みになっているので「次のお題」では入りません。同じ題で作り直すときは、手入力するか、お題リストの「戻す」→「このお題にする」で選んでください。
        </p>
      )}
      <TopicWarnings saveWarning={topicSaveWarning} loadError={showSetupForm ? topicLoadError : null} />
      {showSetupForm && (
        <SetupForm
          onCreate={handleSetupSubmit}
          topics={topics.items}
          onAppendTopics={handleAppendTopics}
          onRestoreTopic={handleRestoreTopic}
          topicLoadError={topicLoadError}
          isSubmitting={isCreating || (!!rebuilding && !roomReady)}
          onCancel={isSettingUpNewMatch ? () => setIsSettingUpNewMatch(false) : undefined}
        />
      )}
      {createError && <p className="error">{createError}</p>}

      {matchId && (
        <>
          {mcToken && !stored && <p className="error">操作権限を保存できません。再起動後は新しいセッションが必要です。</p>}
          {!authorized && (
            <p className="error">操作権限がありません。「セッションを破棄して新規開始」から作り直してください</p>
          )}
          {!denied && status === "closed" && <p className="error">切断されました。再接続を待っています。</p>}
          {lastError && <p className="error">{lastError}</p>}
          <AudienceLink matchId={matchId} audienceBaseUrl={audienceBaseUrl} />
          {!showSetupForm && authorized &&
            (state ? (
              <div className="app-layout">
                <div className="app-layout__main">
                  <MarkerBar state={state} clock={clock} />
                  <MatchTimer state={state} clock={clock} />
                  <MatchControls state={state} room={room} onSend={sendEvent} enabled={canOperate} error={lastError}
                    onCloseVoting={controller.requestClose} closing={controller.closing} roomReady={roomReady} />
                </div>
                <div className="app-layout__side">
                  {canOperate && <OpsPanel state={state} onSend={sendEvent} />}
                  <TopicListView items={topics.items} loadError={topicLoadError} />
                </div>
              </div>
            ) : (
              <p>状態を読み込み中...</p>
            ))}
        </>
      )}
    </main>
  );
}
