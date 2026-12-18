(function () {
  "use strict";

  const LOG_PREFIX = "[Discord Auto Quest]";
  const DEFAULT_CONCURRENCY = 3; // run up to N quests in parallel in total unless the UI overrides it
  const WORKER_STAGGER_MS = 350; // tiny gap between launching workers so we don't burst-fire requests
  const MAX_RETRY_ATTEMPTS = 5; // exponential backoff attempts for 429 / transient errors
  const MAX_STALL_HEARTBEATS = 5; // consecutive no-progress heartbeats before we give up on a quest
  const MAX_ERROR_RETRIES = 5; // consecutive hard failures before we skip a quest entirely
  const VIDEO_STEP_DELAY = 1000;
  const HEARTBEAT_STEP_DELAY = 20000;
  // Floor/ceiling for 429 backoff. Discord's own `retry_after` is frequently
  // as low as ~300ms, which (if honored literally) makes every worker
  // re-fire in lockstep and cascade straight back into another 429 - so we
  // always wait at least this long regardless of what the server asked for,
  // growing exponentially with each attempt, capped so a bad run of retries
  // can't stall a quest for minutes.
  const RATE_LIMIT_MIN_BACKOFF_MS = 1500;
  const RATE_LIMIT_MAX_BACKOFF_MS = 15000;

  const QuestStatus = {
    QUEUED: "QUEUED",
    RUNNING: "RUNNING",
    COMPLETED: "COMPLETED",
    SKIPPED: "SKIPPED",
    RATE_LIMITED: "RATE_LIMITED",
    STOPPED: "STOPPED",
  };

  const SUPPORTED_TASKS = [
    "WATCH_VIDEO",
    "PLAY_ON_DESKTOP",
    "STREAM_ON_DESKTOP",
    "PLAY_ACTIVITY",
    "WATCH_VIDEO_ON_MOBILE",
  ];

  // Background-tab-resilient delay state (see getBackgroundTimer()/delay()
  // below). Declared up here - alongside every other top-level const/let -
  // so nothing can hit a Temporal Dead Zone ReferenceError. waitForWebpack()
  // can invoke runQuestCode() SYNCHRONOUSLY on its very first check (when
  // Discord's webpack runtime is already present on the page), which runs
  // before any code appearing further down this file has executed, so
  // every const/let referenced anywhere in the call chain must be
  // initialized before that call happens.
  let backgroundTimer; // undefined = not attempted yet, false = unavailable, Worker = ready
  let timerSeq = 0;
  const pendingTimers = new Map();

  // ---------------------------------------------------------------------
  // Idempotency guard - survives across repeated injections of this file
  // into the same page, so clicking "Start All" multiple times can never
  // spawn overlapping loops.
  // ---------------------------------------------------------------------
  const state = (window.__autoQuestState = window.__autoQuestState || {
    status: "idle", // idle | running | paused | stopped
    controller: null,
    listenerAttached: false,
    runId: 0, // monotonically increasing - identifies the "current" run
  });

  if (state.status === "running") {
    log(
      "warn",
      "System",
      "A run is already in progress - ignoring duplicate start request.",
    );
    sendRunState("running");
    return;
  }

  if (state.status === "paused" && state.controller) {
    log("info", "System", "Resuming the previously paused run.");
    state.status = "running";
    state.controller.paused = false;
    sendRunState("running");
    attachControlListener();
    return;
  }

  // Defense in depth: if a previous run's controller is somehow still
  // hanging around (e.g. this script got re-injected while an earlier
  // run's workers hadn't fully settled yet), forcibly abort it *before*
  // replacing it with the new one. Otherwise those zombie workers would
  // keep holding a reference to the old controller forever, Stop (or this
  // new run) would never be able to reach them again, and they'd keep
  // firing requests - and 429 retries - in the background indefinitely.
  if (state.controller) {
    state.controller.stopped = true;
    try {
      state.controller.abortController?.abort();
    } catch (error) {
      /* noop */
    }
  }

  state.runId = (state.runId || 0) + 1;
  const abortController = new AbortController();
  const controller = {
    runId: state.runId,
    paused: false,
    stopped: false,
    abortController,
    signal: abortController.signal,
  };

  state.status = "running";
  state.controller = controller;
  attachControlListener();

  waitForWebpack((webpackRequire) => runQuestCode(webpackRequire, controller));

  // ---------------------------------------------------------------------
  // Control channel (Pause / Resume / Stop coming from quest-home.js)
  // ---------------------------------------------------------------------
  function attachControlListener() {
    if (state.listenerAttached) return;
    state.listenerAttached = true;

    window.addEventListener("message", (event) => {
      if (
        event.source !== window ||
        !event.data ||
        event.data.prefix !== "DISCORD_QUEST_COMPLETER"
      )
        return;
      if (event.data.type !== "QUEST_CONTROL") return;
      if (!state.controller) return;

      const action = event.data.data?.action;

      if (action === "PAUSE") {
        state.controller.paused = true;
        state.status = "paused";
        log("info", "System", "Paused by user.");
        sendRunState("paused");
      } else if (action === "RESUME") {
        state.controller.paused = false;
        state.status = "running";
        log("info", "System", "Resumed by user.");
        sendRunState("running");
      } else if (action === "STOP") {
        state.controller.stopped = true;
        try {
          state.controller.abortController?.abort();
        } catch (error) {
          /* noop */
        }
        state.status = "stopped";
        log("info", "System", "Stop requested by user.");
        sendRunState("stopped");
      }
    });
  }

  // ---------------------------------------------------------------------
  // Logging helpers - structured, timestamped, per-quest
  // ---------------------------------------------------------------------
  function timestamp() {
    return new Date().toTimeString().slice(0, 8);
  }

  function log(level, questName, message) {
    const line = `${LOG_PREFIX} [${timestamp()}] [${questName}] ${message}`;
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.info(line);
  }

  function sendUpdate(type, data) {
    window.postMessage({ prefix: "DISCORD_QUEST_COMPLETER", type, data }, "*");
  }

  function sendRunState(runState) {
    sendUpdate("RUN_STATE", { state: runState });
  }

  // True while `controller` still belongs to the run that is currently
  // registered as "the" active one for this page, i.e. it hasn't been
  // superseded by a newer run. Used to drop stale UI updates/completions
  // coming from a run that's already been replaced, without also
  // silencing the final "Stopped" update a run emits for itself the
  // moment it's told to stop (that run's controller is still
  // `state.controller` at that point, it's just also `stopped`).
  function isRunActive(controller) {
    return !!controller && state.controller === controller;
  }

  function notifyUI(controller, quest, progress, target, completed, status) {
    if (!isRunActive(controller)) return;
    sendUpdate("QUEST_UPDATE", {
      id: quest.id,
      name: quest.config.messages.questName,
      progress,
      target,
      completed,
      status,
    });
  }

  function finishRun(finalState, controller) {
    // A stale/zombie run (one that's already been superseded by a newer
    // run) must never flip the shared state back to idle out from under
    // the run that replaced it - only the run that's still actually
    // registered as the active one is allowed to finish it. This is what
    // stops a quest that finishes/stops early from prematurely flipping
    // the "Start All" button back while other quests/workers (in this run
    // or, worse, a leftover one) are still genuinely running.
    if (controller && !isRunActive(controller)) return;

    if (controller) {
      controller.stopped = true;
      try {
        controller.abortController?.abort();
      } catch (error) {
        /* noop */
      }
    }

    state.status = "idle";
    state.controller = null;
    sendRunState(finalState);
  }

  // ---------------------------------------------------------------------
  // Background-tab-resilient delay. Dedicated Web Workers are not subject
  // to the same aggressive timer throttling that Chrome/Edge apply to
  // backgrounded/"sleeping" tabs, so we hop the wait over to a worker and
  // fall back to a normal timer if workers are unavailable (e.g. blocked
  // by CSP).
  // ---------------------------------------------------------------------
  function getBackgroundTimer() {
    if (backgroundTimer !== undefined) return backgroundTimer;

    try {
      const workerSource = `
        self.onmessage = function (event) {
          const data = event.data;
          setTimeout(function () { self.postMessage({ id: data.id }); }, data.delay);
        };
      `;
      const blob = new Blob([workerSource], { type: "application/javascript" });
      const worker = new Worker(URL.createObjectURL(blob));

      worker.onmessage = (event) => {
        const resolve = pendingTimers.get(event.data.id);
        if (resolve) {
          pendingTimers.delete(event.data.id);
          resolve();
        }
      };
      worker.onerror = () => {
        log(
          "warn",
          "System",
          "Background timer worker failed, falling back to page timers.",
        );
        backgroundTimer = false;
      };

      backgroundTimer = worker;
    } catch (error) {
      backgroundTimer = false;
    }

    return backgroundTimer;
  }

  // `signal`, when provided, lets a Stop (or a new run superseding this
  // one) wake the wait up immediately instead of letting it run its full
  // course - this is what keeps Stop from leaving timers/retries lingering
  // in the background for up to tens of seconds (e.g. HEARTBEAT_STEP_DELAY).
  function delay(ms, signal) {
    if (signal?.aborted) return Promise.resolve();

    return new Promise((resolve) => {
      let settled = false;
      let cancelTimer = () => {};

      const finish = () => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", finish);
        cancelTimer();
        resolve();
      };

      signal?.addEventListener("abort", finish, { once: true });

      const worker = getBackgroundTimer();
      if (!worker) {
        const timeoutId = setTimeout(finish, ms);
        cancelTimer = () => clearTimeout(timeoutId);
        return;
      }

      const id = timerSeq++;
      pendingTimers.set(id, finish);
      worker.postMessage({ id, delay: ms });

      // Safety net: if the worker never answers for any reason, don't hang forever.
      const safetyId = setTimeout(() => {
        if (pendingTimers.has(id)) {
          pendingTimers.delete(id);
          finish();
        }
      }, ms + 5000);

      cancelTimer = () => {
        pendingTimers.delete(id);
        clearTimeout(safetyId);
      };
    });
  }

  // ---------------------------------------------------------------------
  // Rate limit / transient error handling with exponential backoff
  // ---------------------------------------------------------------------
  function isRateLimitError(error) {
    const status =
      error?.status ?? error?.body?.status ?? error?.response?.status;
    return status === 429 || error?.body?.retry_after !== undefined;
  }

  function isTransientError(error) {
    const status = error?.status ?? error?.response?.status;
    return !status || status >= 500;
  }

  // Discord's REST responses put `retry_after` in fractional seconds (e.g.
  // 0.3, 2.5, 5) inside the JSON body; some paths instead surface it via a
  // `Retry-After` header, which is occasionally already in whole
  // milliseconds. There's no explicit unit flag on the value, so we use a
  // simple heuristic: Discord never actually asks quest endpoints to wait
  // more than ~100 real seconds, so anything larger than that is treated
  // as already being milliseconds instead of being (wrongly) multiplied
  // into a multi-hour wait.
  function getRetryAfterMs(error) {
    const raw =
      error?.body?.retry_after ??
      error?.retry_after ??
      error?.response?.headers?.get?.("retry-after");

    const value = typeof raw === "string" ? Number(raw) : raw;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      return null;

    return Math.ceil(value > 100 ? value : value * 1000);
  }

  // Computes how long to wait before the next retry. For 429s we never
  // trust the server's `retry_after` blindly - we take whichever is
  // larger between it and an exponentially growing floor (seeded by
  // RATE_LIMIT_MIN_BACKOFF_MS), capped at RATE_LIMIT_MAX_BACKOFF_MS, plus a
  // little jitter so concurrent workers don't all wake up and re-fire in
  // the same instant.
  function computeBackoffMs(error, attempt, rateLimited) {
    const jitter = Math.random() * 500;

    if (rateLimited) {
      const serverRetryAfter = getRetryAfterMs(error) ?? 0;
      const exponentialFloor = Math.min(
        RATE_LIMIT_MAX_BACKOFF_MS,
        RATE_LIMIT_MIN_BACKOFF_MS * 2 ** attempt,
      );
      return Math.min(
        RATE_LIMIT_MAX_BACKOFF_MS,
        Math.max(serverRetryAfter, exponentialFloor) + jitter,
      );
    }

    return Math.min(30000, 1000 * 2 ** attempt) + jitter;
  }

  function createAbortError() {
    const error = new Error("Run stopped/superseded - aborting request.");
    error.aborted = true;
    return error;
  }

  async function apiPostWithRetry(api, url, body, questName, controller) {
    let attempt = 0;

    while (true) {
      // Never send a request - initial or retry - once this run has been
      // stopped by the user or superseded by a newer run.
      if (controller?.stopped) throw createAbortError();

      try {
        return await api.post({ url, body });
      } catch (error) {
        if (controller?.stopped) throw createAbortError();

        const rateLimited = isRateLimitError(error);
        const transient = isTransientError(error);

        if ((rateLimited || transient) && attempt < MAX_RETRY_ATTEMPTS) {
          const backoffMs = computeBackoffMs(error, attempt, rateLimited);

          log(
            "warn",
            questName,
            `${rateLimited ? "Rate limited (429)" : "Transient error"}, retrying in ${Math.round(backoffMs)}ms (attempt ${attempt + 1}/${MAX_RETRY_ATTEMPTS})`,
          );

          attempt++;
          // Abortable wait - a Stop (or a new run superseding this one)
          // wakes this up immediately instead of waiting out the full
          // backoff before noticing.
          await delay(backoffMs, controller?.signal);
          if (controller?.stopped) throw createAbortError();
          continue;
        }

        throw error;
      }
    }
  }

  // ---------------------------------------------------------------------
  // Webpack / store discovery
  // ---------------------------------------------------------------------
  function waitForWebpack(callback) {
    const checkInterval = 100;
    const maxAttempts = 100;
    let attempts = 0;

    const check = () => {
      if (attempts >= maxAttempts) return;

      if (typeof window.webpackChunkdiscord_app === "undefined") {
        attempts++;
        setTimeout(check, checkInterval);
        return;
      }

      try {
        const originalJQuery = window.$;
        delete window.$;

        const webpackRequire = window.webpackChunkdiscord_app.push([
          [Symbol()],
          {},
          (require) => require,
        ]);
        window.webpackChunkdiscord_app.pop();

        if (originalJQuery) window.$ = originalJQuery;

        if (
          !webpackRequire ||
          !webpackRequire.c ||
          Object.keys(webpackRequire.c).length < 10
        ) {
          attempts++;
          setTimeout(check, checkInterval);
          return;
        }

        callback(webpackRequire);
      } catch (error) {
        attempts++;
        setTimeout(check, checkInterval);
      }
    };

    check();
  }

  function findModule(webpackRequire, filter) {
    for (const module of Object.values(webpackRequire.c)) {
      if (module?.exports) {
        const exports = module.exports;
        if (exports.A && filter(exports.A)) return exports.A;
        if (exports.Ay && filter(exports.Ay)) return exports.Ay;
        if (exports.ZP && filter(exports.ZP)) return exports.ZP;
        if (filter(exports)) return exports;
      }
    }
    return null;
  }

  function loadStores(webpackRequire) {
    try {
      const QuestsStore = findModule(
        webpackRequire,
        (m) => m.__proto__?.getQuest,
      );
      const ChannelStore = findModule(
        webpackRequire,
        (m) => m.__proto__?.getAllThreadsForParent,
      );
      const GuildChannelStore = findModule(
        webpackRequire,
        (m) => m.getSFWDefaultChannel,
      );
      const VoiceStateStore = findModule(
        webpackRequire,
        (m) => m.getVoiceStatesForChannel,
      );
      const UserStore = findModule(
        webpackRequire,
        (m) => m.getCurrentUser && m.getUser,
      );
      const api = findModule(webpackRequire, (m) => m.Bo?.get || m.tn?.get);

      if (!QuestsStore || !api) return null;

      return {
        QuestsStore,
        ChannelStore,
        GuildChannelStore,
        VoiceStateStore,
        UserStore,
        api: api.Bo || api.tn || api,
      };
    } catch (error) {
      return null;
    }
  }

  // ---------------------------------------------------------------------
  // Quest discovery / state
  // ---------------------------------------------------------------------
  function getActiveQuests(QuestsStore) {
    return [...QuestsStore.quests.values()].filter((quest) => {
      const isExpired =
        new Date(quest.config.expiresAt).getTime() <= Date.now();
      const isCompleted = !!quest.userStatus?.completedAt;
      const isEnrolled = !!quest.userStatus?.enrolledAt;
      const taskConfig = quest.config.taskConfig ?? quest.config.taskConfigV2;
      const hasSupportedTask = SUPPORTED_TASKS.some(
        (type) => taskConfig?.tasks?.[type] != null,
      );

      return isEnrolled && !isCompleted && !isExpired && hasSupportedTask;
    });
  }

  function initializeQuestState(quest) {
    const taskConfig = quest.config.taskConfig ?? quest.config.taskConfigV2;
    const taskType = SUPPORTED_TASKS.find(
      (type) => taskConfig?.tasks?.[type] != null,
    );

    const taskData = taskType ? taskConfig?.tasks?.[taskType] : undefined;
    const secondsNeeded = taskData?.target ?? 0;
    const currentProgress =
      quest.userStatus?.progress?.[taskType]?.value ??
      quest.userStatus?.streamProgressSeconds ??
      0;

    return {
      quest,
      taskType,
      secondsNeeded,
      currentProgress,
      completed: currentProgress >= secondsNeeded,
      skipped: false,
      lastProgress: currentProgress,
      stallCount: 0,
      errorCount: 0,
      enrolledAt: new Date(quest.userStatus.enrolledAt).getTime(),
      questName: quest.config.messages.questName,
    };
  }

  function resolveStreamChannelId(quest, stores) {
    const { ChannelStore, GuildChannelStore } = stores;
    let channelId = ChannelStore?.getSortedPrivateChannels()[0]?.id;

    if (!channelId && GuildChannelStore) {
      const guilds = Object.values(GuildChannelStore.getAllGuilds());
      const voice = guilds.find((g) => g?.VOCAL?.length > 0);
      if (voice) channelId = voice.VOCAL[0].channel.id;
    }

    return channelId ?? null;
  }

  // Best-effort check: returns true/false when we can tell for sure, or
  // null when we genuinely don't know (in which case we don't block).
  function hasOtherUserInVoice(stores, channelId) {
    try {
      const { VoiceStateStore, UserStore } = stores;
      if (!VoiceStateStore || !UserStore || !channelId) return null;

      const voiceStates = VoiceStateStore.getVoiceStatesForChannel(channelId);
      if (!voiceStates) return null;

      const currentUserId = UserStore.getCurrentUser()?.id;
      const others = Object.keys(voiceStates).filter(
        (id) => id !== currentUserId,
      );
      return others.length > 0;
    } catch (error) {
      return null;
    }
  }

  // ---------------------------------------------------------------------
  // Per-quest step processors
  // ---------------------------------------------------------------------
  async function processVideoStep(questState, api, controller) {
    const { quest, secondsNeeded, currentProgress, questName } = questState;
    const speed = 1;
    const nextTime = Math.min(
      secondsNeeded,
      currentProgress + speed + Math.random(),
    );

    try {
      const res = await apiPostWithRetry(
        api,
        `/quests/${quest.id}/video-progress`,
        { timestamp: nextTime },
        questName,
        controller,
      );
      questState.errorCount = 0;
      questState.currentProgress = nextTime;
      notifyUI(
        controller,
        quest,
        Math.floor(questState.currentProgress),
        secondsNeeded,
        false,
        QuestStatus.RUNNING,
      );

      if (
        res.body.completed_at !== null ||
        questState.currentProgress >= secondsNeeded
      ) {
        questState.completed = true;
        notifyUI(
          controller,
          quest,
          secondsNeeded,
          secondsNeeded,
          true,
          QuestStatus.COMPLETED,
        );
        log("info", questName, "Completed");
        await apiPostWithRetry(
          api,
          `/quests/${quest.id}/video-progress`,
          { timestamp: secondsNeeded },
          questName,
          controller,
        );
      }
    } catch (error) {
      // The run was stopped (or superseded by a newer one) while this
      // request/retry was in flight - bail out silently. The quest loop's
      // own `controller.stopped` check is what actually transitions the
      // UI to "Stopped"; counting this as a failure (or re-emitting a
      // progress status here) would both be wrong and could race with
      // that transition.
      if (error?.aborted) return;

      questState.errorCount++;
      log(
        "error",
        questName,
        `Video progress update failed: ${error?.message ?? error}`,
      );

      if (questState.errorCount >= MAX_ERROR_RETRIES) {
        questState.completed = true;
        questState.skipped = true;
        log(
          "warn",
          questName,
          `Giving up after ${MAX_ERROR_RETRIES} consecutive failures - skipped.`,
        );
        notifyUI(
          controller,
          quest,
          Math.floor(questState.currentProgress),
          secondsNeeded,
          false,
          QuestStatus.SKIPPED,
        );
      } else {
        notifyUI(
          controller,
          quest,
          Math.floor(questState.currentProgress),
          secondsNeeded,
          false,
          QuestStatus.RATE_LIMITED,
        );
      }
    }
  }

  async function processHeartbeatStep(questState, stores, controller) {
    const { api } = stores;
    const { quest, taskType, secondsNeeded, questName } = questState;

    const channelId = resolveStreamChannelId(quest, stores);
    const streamKey = channelId ? `call:${channelId}:1` : `call:${quest.id}:1`;

    try {
      const response = await apiPostWithRetry(
        api,
        `/quests/${quest.id}/heartbeat`,
        { stream_key: streamKey, terminal: false },
        questName,
        controller,
      );
      questState.errorCount = 0;

      const serverProgress = response.body?.progress?.[taskType]?.value ?? 0;
      questState.stallCount =
        serverProgress <= questState.lastProgress
          ? questState.stallCount + 1
          : 0;
      questState.lastProgress = serverProgress;
      questState.currentProgress = serverProgress;

      const isComplete = questState.currentProgress >= secondsNeeded;
      notifyUI(
        controller,
        quest,
        Math.floor(questState.currentProgress),
        secondsNeeded,
        isComplete,
        isComplete ? QuestStatus.COMPLETED : QuestStatus.RUNNING,
      );

      if (isComplete) {
        await apiPostWithRetry(
          api,
          `/quests/${quest.id}/heartbeat`,
          { stream_key: streamKey, terminal: true },
          questName,
          controller,
        );
        questState.completed = true;
        log("info", questName, "Completed");
        return;
      }

      if (questState.stallCount >= MAX_STALL_HEARTBEATS) {
        questState.completed = true;
        questState.skipped = true;
        log(
          "warn",
          questName,
          `No progress after ${MAX_STALL_HEARTBEATS} heartbeats - skipped (likely needs another user in the voice channel).`,
        );
        notifyUI(
          controller,
          quest,
          Math.floor(questState.currentProgress),
          secondsNeeded,
          false,
          QuestStatus.SKIPPED,
        );
      }
    } catch (error) {
      // See the matching comment in processVideoStep() - the run was
      // stopped/superseded mid-request, so just exit quietly and let the
      // quest loop's own stop check handle the UI transition.
      if (error?.aborted) return;

      questState.errorCount++;
      log("error", questName, `Heartbeat failed: ${error?.message ?? error}`);

      if (questState.errorCount >= MAX_ERROR_RETRIES) {
        questState.completed = true;
        questState.skipped = true;
        log(
          "warn",
          questName,
          `Giving up after ${MAX_ERROR_RETRIES} consecutive failures - skipped.`,
        );
        notifyUI(
          controller,
          quest,
          Math.floor(questState.currentProgress),
          secondsNeeded,
          false,
          QuestStatus.SKIPPED,
        );
      } else {
        notifyUI(
          controller,
          quest,
          Math.floor(questState.currentProgress),
          secondsNeeded,
          false,
          QuestStatus.RATE_LIMITED,
        );
      }
    }
  }

  // ---------------------------------------------------------------------
  // Single quest loop + bounded concurrency pool
  // ---------------------------------------------------------------------
  async function runQuestLoop(questState, stores, controller) {
    const { questName } = questState;

    if (questState.taskType === "STREAM_ON_DESKTOP") {
      const channelId = resolveStreamChannelId(questState.quest, stores);
      const otherUserPresent = hasOtherUserInVoice(stores, channelId);

      if (otherUserPresent === false) {
        questState.completed = true;
        questState.skipped = true;
        log(
          "warn",
          questName,
          "Skipped - streaming quests need another user in the voice channel.",
        );
        notifyUI(
          controller,
          questState.quest,
          Math.floor(questState.currentProgress),
          questState.secondsNeeded,
          false,
          QuestStatus.SKIPPED,
        );
        return;
      }
    }

    log("info", questName, "Starting");
    notifyUI(
      controller,
      questState.quest,
      Math.floor(questState.currentProgress),
      questState.secondsNeeded,
      false,
      QuestStatus.RUNNING,
    );

    while (!questState.completed) {
      if (controller.stopped) {
        log("warn", questName, "Stopped before completion.");
        notifyUI(
          controller,
          questState.quest,
          Math.floor(questState.currentProgress),
          questState.secondsNeeded,
          false,
          QuestStatus.STOPPED,
        );
        return;
      }

      if (controller.paused) {
        await delay(500, controller.signal);
        continue;
      }

      const isVideo = (questState.taskType ?? "").startsWith("WATCH_VIDEO");

      if (isVideo) {
        await processVideoStep(questState, stores.api, controller);
        if (!questState.completed)
          await delay(
            VIDEO_STEP_DELAY + Math.random() * 500,
            controller.signal,
          );
      } else {
        await processHeartbeatStep(questState, stores, controller);
        if (!questState.completed)
          await delay(
            HEARTBEAT_STEP_DELAY + Math.random() * 2000,
            controller.signal,
          );
      }
    }
  }

  async function runQuestQueue(questStates, stores, controller, concurrency) {
    const queue = questStates.filter((s) => !s.completed);
    if (queue.length === 0) return;

    // A non-finite/zero/negative concurrency (the "All" UI option) means
    // "don't cap it" - just run every queued quest at once.
    const effectiveConcurrency =
      Number.isFinite(concurrency) && concurrency > 0
        ? concurrency
        : queue.length;
    const workerCount = Math.min(effectiveConcurrency, queue.length);
    if (workerCount <= 0) return;

    let cursor = 0;
    async function worker() {
      while (true) {
        if (controller.stopped) return;
        const index = cursor++;
        if (index >= queue.length) return;
        await runQuestLoop(queue[index], stores, controller);
      }
    }

    const workers = [];
    for (let i = 0; i < workerCount; i++) {
      if (controller.stopped) break;
      // A small stagger (not a batching delay) so we don't fire every
      // worker's first request in the exact same millisecond - Discord's
      // own 429 retry_after backoff (handled in apiPostWithRetry) still
      // covers us if we ever do get rate limited.
      if (i > 0)
        await delay(WORKER_STAGGER_MS + Math.random() * 150, controller.signal);
      workers.push(worker());
    }
    await Promise.allSettled(workers);
  }

  // Keeps long-running PLAY_ON_DESKTOP/STREAM_ON_DESKTOP/PLAY_ACTIVITY
  // quests (which can take up to 900s to verify) from ever blocking quick
  // WATCH_VIDEO(_ON_MOBILE) quests - each task family gets its own
  // independent worker pool instead of sharing one queue/cursor, so a
  // handful of long game quests can no longer starve video quests that
  // would otherwise finish in a fraction of the time.
  //
  // concurrency is a single, shared budget across BOTH pools, not a
  // per-pool limit. Previously each pool got the full value (e.g. picking
  // 6 spun up 6 video workers AND 6 game/stream workers, up to 12
  // simultaneous requests), which is exactly what triggered Discord 429
  // storms. Video quests fire a request roughly once a second and finish
  // quickly, so they get first claim on any budget left over after both
  // pools get their guaranteed minimum; game/stream quests only send a
  // heartbeat every ~20s, so they need far fewer workers. Every pool that
  // actually has quests queued still gets at least one worker so it is
  // never left completely starved - the only time this can push the
  // total slightly above the user's configured number is a concurrency
  // of 1 with both pools active, where 2 workers (1 each) is the minimum
  // possible without abandoning one of them outright.
  async function runQuestQueues(questStates, stores, controller, concurrency) {
    const videoStates = questStates.filter((s) =>
      (s.taskType ?? "").startsWith("WATCH_VIDEO"),
    );
    const otherStates = questStates.filter(
      (s) => s.taskType && !s.taskType.startsWith("WATCH_VIDEO"),
    );

    const { videoConcurrency, otherConcurrency } = splitConcurrency(
      concurrency,
      videoStates.length,
      otherStates.length,
    );

    await Promise.allSettled([
      runQuestQueue(videoStates, stores, controller, videoConcurrency),
      runQuestQueue(otherStates, stores, controller, otherConcurrency),
    ]);
  }

  // Divides a single concurrency budget between the video and game/stream
  // pools - see the comment on runQuestQueues() above for why this can't
  // simply hand the full value to each pool.
  function splitConcurrency(concurrency, videoCount, otherCount) {
    const videoHasQuests = videoCount > 0;
    const otherHasQuests = otherCount > 0;

    if (!Number.isFinite(concurrency)) {
      // No cap - each pool is bounded only by its own queue length.
      return { videoConcurrency: videoCount, otherConcurrency: otherCount };
    }

    const activePools = (videoHasQuests ? 1 : 0) + (otherHasQuests ? 1 : 0);
    let videoConcurrency = videoHasQuests ? 1 : 0;
    let otherConcurrency = otherHasQuests ? 1 : 0;

    // Never dip below one worker per active pool - exceeding the user's
    // configured number here (only possible at concurrency 1 with both
    // pools active) is preferable to silently never running an entire
    // pool of quests.
    let budget = Math.max(concurrency, activePools) - activePools;

    if (budget > 0 && videoHasQuests) {
      const extra = Math.min(budget, videoCount - videoConcurrency);
      videoConcurrency += extra;
      budget -= extra;
    }
    if (budget > 0 && otherHasQuests) {
      const extra = Math.min(budget, otherCount - otherConcurrency);
      otherConcurrency += extra;
      budget -= extra;
    }

    return { videoConcurrency, otherConcurrency };
  }

  // Reads the concurrency the UI asked for (set on window.__QUEST_CONCURRENCY
  // right before this script is injected - see background.js), falling back
  // to DEFAULT_CONCURRENCY if it's missing/invalid. "all"/"ALL" (or any
  // non-finite/non-positive value) means "no cap".
  function resolveConcurrency() {
    if (!("__QUEST_CONCURRENCY" in window)) return DEFAULT_CONCURRENCY;

    const raw = window.__QUEST_CONCURRENCY;
    try {
      delete window.__QUEST_CONCURRENCY;
    } catch (e) {
      /* noop */
    }

    if (typeof raw === "string" && raw.toLowerCase() === "all") return Infinity;

    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_CONCURRENCY;
  }

  // ---------------------------------------------------------------------
  // Entry point
  // ---------------------------------------------------------------------
  async function runQuestCode(webpackRequire, controller) {
    try {
      const version = window.__QUEST_VERSION || "unknown";
      if ("__QUEST_VERSION" in window) {
        try {
          delete window.__QUEST_VERSION;
        } catch (e) {
          /* noop */
        }
      }
      log("info", "System", `Initializing... (v${version})`);

      const stores = loadStores(webpackRequire);
      if (!stores) {
        log(
          "error",
          "System",
          "Could not locate required Discord internals. Try refreshing the page.",
        );
        finishRun("stopped", controller);
        return;
      }

      const activeQuests = getActiveQuests(stores.QuestsStore);
      if (activeQuests.length === 0) {
        log("info", "System", "You don't have any uncompleted active quests!");
        finishRun("completed", controller);
        return;
      }

      const initializedStates = activeQuests.map((quest) =>
        initializeQuestState(quest),
      );

      // Defense in depth: a malformed/unrecognized taskConfig shape could
      // still slip through getActiveQuests' hasSupportedTask filter (e.g. a
      // brand-new quest type Discord ships before we add support for it).
      // Never let one bad quest crash runQuestQueues() for everyone else -
      // just skip it with a warning and keep going.
      const questStates = initializedStates.filter((s) => {
        if (s.taskType) return true;
        log(
          "warn",
          s.questName ?? "Unknown quest",
          "Skipped - unrecognized/missing task type on this quest.",
        );
        notifyUI(
          controller,
          s.quest,
          0,
          s.secondsNeeded,
          false,
          QuestStatus.SKIPPED,
        );
        return false;
      });

      if (questStates.length === 0) {
        log(
          "info",
          "System",
          "No quests with a supported task type were found!",
        );
        finishRun("completed", controller);
        return;
      }

      // Bail out quietly if a newer run has already taken over while we
      // were still discovering quests above (e.g. Stop+Start fired in very
      // quick succession) - this run is no longer the active one, so it
      // must never touch shared state or emit UI updates from here on.
      if (!isRunActive(controller)) return;

      sendUpdate(
        "QUEST_LIST",
        questStates.map((s) => ({
          id: s.quest.id,
          name: s.questName,
          progress: Math.floor(s.currentProgress),
          target: s.secondsNeeded,
          completed: s.completed,
          status: s.completed ? QuestStatus.COMPLETED : QuestStatus.QUEUED,
        })),
      );

      const concurrency = resolveConcurrency();
      log(
        "info",
        "System",
        `Running ${questStates.length} quest(s) with up to ${
          concurrency === Infinity ? "unlimited" : concurrency
        } running in parallel in total (video quests get priority over game/stream quests for the shared slots).`,
      );
      // runQuestQueues() internally Promise.allSettled()s every worker in
      // both pools (video + game/stream), so this await only resolves once
      // ALL of them have genuinely finished/stopped - there is no path that
      // lets a single quest finishing/stopping early resolve this early.
      await runQuestQueues(questStates, stores, controller, concurrency);

      if (controller.stopped) {
        log("info", "System", "Run stopped by user.");
        finishRun("stopped", controller);
      } else {
        log("info", "System", "All quests processed.");
        finishRun("completed", controller);
      }
    } catch (error) {
      log("error", "System", `Unexpected error: ${error?.message ?? error}`);
      finishRun("stopped", controller);
    }
  }
})();
