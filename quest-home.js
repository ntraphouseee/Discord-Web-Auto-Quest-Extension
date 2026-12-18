(function () {
  "use strict";

  let isPanelExpanded = false;
  let expandButtonReference;
  let runState = "idle"; // idle | starting | running | paused | stopped
  const questStateCache = new Map();

  const DEFAULT_CONCURRENCY = 3; // keep in sync with quest-code.js's DEFAULT_CONCURRENCY
  const MIN_CONCURRENCY = 1;
  const MAX_CONCURRENCY = 20;
  let selectedConcurrency = DEFAULT_CONCURRENCY;

  let elements = null; // populated once the button exists

  const STATUS_META = {
    QUEUED: { label: "Queued", color: "#aaa" },
    RUNNING: { label: "Running", color: "#5865f2" },
    COMPLETED: { label: "Done", color: "#43b581" },
    SKIPPED: { label: "Skipped", color: "#faa61a" },
    RATE_LIMITED: { label: "Rate-limited", color: "#f04747" },
    STOPPED: { label: "Stopped", color: "#f04747" },
  };

  const STYLES = {
    button: `
      position: fixed;
      bottom: 20px;
      right: 20px;
      z-index: 10000;
      background: white;
      color: black;
      border: none;
      border-radius: 10px;
      padding: 8px 16px;
      cursor: pointer;
      box-shadow: 0 4px 12px rgba(0,0,0,0.1);
      transition: background-color 0.2s ease, color 0.2s ease, transform 0.2s ease, box-shadow 0.2s ease;
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      display: flex;
      align-items: center;
      gap: 4px;
      font-size: 14px;
      font-weight: 600;
    `,
    icon: `
      width: 15px;
      height: 15px;
      flex-shrink: 0;
    `,
    text: `
      flex: 1;
      text-align: center;
      white-space: nowrap;
      padding: 0 6px;
    `,
    controlButton: `
      background: rgba(218, 218, 218, 0.1);
      border: 1px solid #eeededff;
      border-radius: 4px;
      color: black;
      cursor: pointer;
      font-size: 11px;
      font-weight: 600;
      padding: 4px 7px;
      transition: transform 0.2s ease, background-color 0.2s ease;
    `,
    expandButton: `
      background: rgba(218, 218, 218, 0.1);
      border: 1px solid #eeededff;
      border-radius: 4px;
      color: black;
      cursor: pointer;
      font-size: 12px;
      padding: 4px;
      display: flex;
      align-items: center;
      justify-content: center;
      transition: transform 0.3s ease;
      transform: rotate(0deg);
    `,
    panel: `
      position: fixed;
      bottom: 65px;
      right: 20px;
      z-index: 9999;
      background: black;
      color: white;
      border-radius: 10px;
      padding: 16px;
      width: 250px;
      box-shadow: 0 8px 24px rgba(0,0,0,0.5);
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
    `,
    questList: `
      margin-bottom: 5px;
      max-height: 200px;
      overflow-y: auto;
    `,
    questItem: `
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 8px;
      font-size: 13px;
    `,
    questName: `
      flex: 1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
      margin-right: 8px;
      color: #eee;
    `,
    questProgress: `
      font-family: monospace;
      color: #aaa;
      font-size: 12px;
      white-space: nowrap;
    `,
    concurrencyRow: `
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      margin-bottom: 10px;
      padding-bottom: 10px;
      border-bottom: 1px solid #333;
    `,
    concurrencyLabel: `
      font-size: 12px;
      color: #ccc;
      white-space: nowrap;
    `,
    concurrencyInput: `
      background: #1a1a1a;
      color: #eee;
      border: 1px solid #333;
      border-radius: 4px;
      font-size: 12px;
      padding: 3px 6px;
      width: 50px;
      text-align: center;
    `,
  };

  function timestamp() {
    return new Date().toTimeString().slice(0, 8);
  }

  function uiLog(message) {
    console.info(`[Discord Auto Quest UI] [${timestamp()}] ${message}`);
  }

  function postControl(action) {
    window.postMessage(
      {
        prefix: "DISCORD_QUEST_COMPLETER",
        type: "QUEST_CONTROL",
        data: { action },
      },
      "*",
    );
  }

  function notifyBackgroundRunState(newRunState) {
    if (typeof chrome === "undefined" || !chrome.runtime) return;
    chrome.runtime.sendMessage(
      { action: "questRunState", state: newRunState },
      () => {
        // Swallow lastError - background may legitimately not need to respond.
        void chrome.runtime.lastError;
      },
    );
  }

  // -----------------------------------------------------------------
  // Concurrency setting (how many quests run in parallel, in total)
  // -----------------------------------------------------------------
  function isValidConcurrency(value) {
    const parsed = Number(value);
    return (
      value !== undefined &&
      value !== null &&
      value !== "" &&
      Number.isInteger(parsed) &&
      parsed >= MIN_CONCURRENCY &&
      parsed <= MAX_CONCURRENCY
    );
  }

  function loadConcurrencySetting(callback) {
    if (
      typeof chrome === "undefined" ||
      !chrome.storage ||
      !chrome.storage.local
    ) {
      if (callback) callback();
      return;
    }

    chrome.storage.local.get(["questConcurrency"], (result) => {
      const saved = result && result.questConcurrency;
      selectedConcurrency = isValidConcurrency(saved)
        ? Number(saved)
        : DEFAULT_CONCURRENCY;
      if (callback) callback();
    });
  }

  // Validates the user-entered value, falling back to DEFAULT_CONCURRENCY
  // when it's empty/invalid, persists the resolved value, and returns it so
  // the caller can reflect the (possibly corrected) number back into the
  // input field.
  function setSelectedConcurrency(rawValue) {
    selectedConcurrency = isValidConcurrency(rawValue)
      ? Number(rawValue)
      : DEFAULT_CONCURRENCY;

    if (
      typeof chrome !== "undefined" &&
      chrome.storage &&
      chrome.storage.local
    ) {
      chrome.storage.local.set({ questConcurrency: selectedConcurrency });
    }

    uiLog(`Parallel quest limit set to ${selectedConcurrency}.`);
    return selectedConcurrency;
  }

  function createQuestButton() {
    if (!window.location.pathname.includes("/quest-home")) {
      removeElements();
      return;
    }

    if (document.getElementById("DiscordQuestButton")) return;

    const button = document.createElement("div");
    button.id = "DiscordQuestButton";
    button.style.cssText = STYLES.button;

    const icon = document.createElement("img");
    icon.src =
      "https://cdn.prod.website-files.com/6257adef93867e50d84d30e2/66e3d8014ea898f3a4b2156c_Symbol.svg";
    icon.alt = "Quest Icon";
    icon.style.cssText = STYLES.icon;
    button.appendChild(icon);

    const textLabel = document.createElement("span");
    textLabel.textContent = "Start All";
    textLabel.style.cssText = STYLES.text;
    button.appendChild(textLabel);

    const pauseButton = document.createElement("button");
    pauseButton.textContent = "Pause";
    pauseButton.style.cssText = STYLES.controlButton + " display: none;";
    pauseButton.addEventListener("click", (e) => {
      e.stopPropagation();
      handlePauseResumeClick();
    });
    button.appendChild(pauseButton);

    const stopButton = document.createElement("button");
    stopButton.textContent = "Stop";
    stopButton.style.cssText = STYLES.controlButton + " display: none;";
    stopButton.addEventListener("click", (e) => {
      e.stopPropagation();
      handleStopClick();
    });
    button.appendChild(stopButton);

    const expandButton = document.createElement("button");
    const arrowIcon = document.createElement("img");
    arrowIcon.src =
      "https://pic.onlinewebfonts.com/thumbnails/icons_378683.svg";
    arrowIcon.style.cssText =
      "width: 10px; height: 10px; display: block; pointer-events: none;";
    expandButton.appendChild(arrowIcon);
    expandButton.style.cssText = STYLES.expandButton;
    expandButton.addEventListener("click", (e) => {
      e.stopPropagation();
      togglePanel();
    });
    button.appendChild(expandButton);
    expandButtonReference = expandButton;

    button.addEventListener("mouseenter", () => {
      button.style.transform = "translateY(-2px)";
      button.style.boxShadow = "0 6px 16px rgba(0,0,0,0.2)";
    });

    button.addEventListener("mouseleave", () => {
      button.style.transform = "translateY(0)";
      button.style.boxShadow = "0 4px 12px rgba(0,0,0,0.1)";
    });

    textLabel.addEventListener("click", () => handleStartClick());
    icon.addEventListener("click", () => handleStartClick());

    document.body.appendChild(button);

    elements = {
      button,
      textLabel,
      icon,
      pauseButton,
      stopButton,
      expandButton,
    };
    applyRunStateToUI();

    if (isPanelExpanded) {
      createExpandedPanel();
    }
  }

  // -----------------------------------------------------------------
  // Start / Pause / Resume / Stop handlers
  // -----------------------------------------------------------------
  function handleStartClick() {
    if (
      runState === "running" ||
      runState === "starting" ||
      runState === "paused"
    ) {
      uiLog("Start ignored - a run is already active.");
      return;
    }

    if (typeof chrome === "undefined" || !chrome.runtime) {
      flashMessage("Extension Error", "#ff4444", true);
      return;
    }

    runState = "starting";
    applyRunStateToUI();
    uiLog("Start All clicked.");

    chrome.runtime.sendMessage(
      { action: "executeQuestCode", concurrency: selectedConcurrency },
      (response) => {
        if (chrome.runtime.lastError) {
          console.error("Discord Auto Quest Error:", chrome.runtime.lastError);
          runState = "idle";
          applyRunStateToUI();
          flashMessage("Error", "black", true);
          return;
        }

        if (response && response.success) {
          runState = "running";
          applyRunStateToUI();
          notifyBackgroundRunState("running");
        } else if (response && response.alreadyRunning) {
          uiLog("Background reports a run is already active for this tab.");
          runState = "running";
          applyRunStateToUI();
        } else {
          runState = "idle";
          applyRunStateToUI();
          flashMessage("Error", "black", true);
        }
      },
    );
  }

  function handlePauseResumeClick() {
    if (runState === "running") {
      postControl("PAUSE");
      runState = "paused";
      uiLog("Pause clicked.");
    } else if (runState === "paused") {
      postControl("RESUME");
      runState = "running";
      uiLog("Resume clicked.");
    }
    applyRunStateToUI();
    notifyBackgroundRunState(runState);
  }

  function handleStopClick() {
    if (runState !== "running" && runState !== "paused") return;
    postControl("STOP");
    uiLog("Stop clicked.");
    runState = "idle";
    applyRunStateToUI();
    notifyBackgroundRunState("stopped");
  }

  function flashMessage(message, bgColor, invertIcons) {
    if (!elements) return;
    const { button, textLabel, icon, expandButton } = elements;
    const previousBg = button.style.background;
    const previousColor = button.style.color;

    textLabel.textContent = message;
    button.style.background = bgColor;
    button.style.color = "white";
    if (invertIcons) {
      icon.style.filter = "brightness(0) invert(1)";
      expandButton.style.filter = "brightness(0) invert(1)";
    }

    setTimeout(() => {
      button.style.background = previousBg || "white";
      button.style.color = previousColor || "black";
      icon.style.filter = "";
      expandButton.style.filter = "";
      applyRunStateToUI();
    }, 2000);
  }

  // -----------------------------------------------------------------
  // UI state <-> runState sync
  // -----------------------------------------------------------------
  function applyRunStateToUI() {
    if (!elements) return;
    const { button, textLabel, pauseButton, stopButton } = elements;

    const showControls = runState === "running" || runState === "paused";
    pauseButton.style.display = showControls ? "inline-block" : "none";
    stopButton.style.display = showControls ? "inline-block" : "none";
    pauseButton.textContent = runState === "paused" ? "Resume" : "Pause";

    switch (runState) {
      case "starting":
        textLabel.textContent = "Starting...";
        button.style.background = "black";
        button.style.color = "white";
        break;
      case "running":
        textLabel.textContent = "Running";
        button.style.background = "#5865f2";
        button.style.color = "white";
        break;
      case "paused":
        textLabel.textContent = "Paused";
        button.style.background = "#faa61a";
        button.style.color = "black";
        break;
      default:
        textLabel.textContent = "Start All";
        button.style.background = "white";
        button.style.color = "black";
        break;
    }

    const concurrencyInput = document.getElementById(
      "DiscordQuestConcurrencyInput",
    );
    if (concurrencyInput) {
      concurrencyInput.disabled =
        runState === "running" ||
        runState === "starting" ||
        runState === "paused";
    }
  }

  // -----------------------------------------------------------------
  // Quest list / progress panel
  // -----------------------------------------------------------------
  function createExpandedPanel() {
    if (document.getElementById("DiscordQuestPanel")) return;

    const panel = document.createElement("div");
    panel.id = "DiscordQuestPanel";
    panel.style.cssText = STYLES.panel;

    const concurrencyRow = document.createElement("div");
    concurrencyRow.style.cssText = STYLES.concurrencyRow;

    const concurrencyLabel = document.createElement("label");
    concurrencyLabel.textContent = "Parallel quests";
    concurrencyLabel.setAttribute("for", "DiscordQuestConcurrencyInput");
    concurrencyLabel.style.cssText = STYLES.concurrencyLabel;

    const concurrencyInput = document.createElement("input");
    concurrencyInput.type = "number";
    concurrencyInput.id = "DiscordQuestConcurrencyInput";
    concurrencyInput.min = String(MIN_CONCURRENCY);
    concurrencyInput.max = String(MAX_CONCURRENCY);
    concurrencyInput.step = "1";
    concurrencyInput.style.cssText = STYLES.concurrencyInput;
    concurrencyInput.setAttribute(
      "aria-label",
      `Maximum number of quests to run in parallel (${MIN_CONCURRENCY}-${MAX_CONCURRENCY})`,
    );
    concurrencyInput.value = String(selectedConcurrency);
    concurrencyInput.disabled =
      runState === "running" ||
      runState === "starting" ||
      runState === "paused";
    concurrencyInput.addEventListener("click", (e) => e.stopPropagation());
    concurrencyInput.addEventListener("keydown", (e) => e.stopPropagation());
    concurrencyInput.addEventListener("change", (e) => {
      e.stopPropagation();
      // setSelectedConcurrency() validates/falls back and returns the
      // resolved value - reflect it back into the field so an empty or
      // out-of-range entry visibly snaps back to a safe number.
      const resolved = setSelectedConcurrency(concurrencyInput.value);
      concurrencyInput.value = String(resolved);
    });

    concurrencyRow.appendChild(concurrencyLabel);
    concurrencyRow.appendChild(concurrencyInput);
    panel.appendChild(concurrencyRow);

    const questListContainer = document.createElement("div");
    questListContainer.id = "DiscordQuestList";
    questListContainer.style.cssText = STYLES.questList;

    if (questStateCache.size > 0) {
      questStateCache.forEach((quest) =>
        updateQuestItemUI(questListContainer, quest),
      );
    } else {
      const empty = document.createElement("p");
      empty.textContent = 'Click "Start All" to load your active quests.';
      empty.style.cssText = "margin: 0 0 8px 0; font-size: 12px; color: #888;";
      questListContainer.appendChild(empty);
    }

    panel.appendChild(questListContainer);

    const title = document.createElement("h3");
    title.textContent = "Discord ID | Auto Quest";
    title.style.cssText =
      "margin: 0 0 12px 0; font-size: 16px; font-weight: bold; border-top: 1px solid #333; padding-top: 12px;";
    panel.appendChild(title);

    const credit = document.createElement("p");
    credit.style.cssText = "margin: 0; font-size: 14px; color: #ccc;";
    credit.innerHTML =
      'Credits by <a href="https://github.com/nvckai/Discord-Web-Auto-Quest-Extension" target="_blank" style="color: #fff; font-weight: bold; text-decoration: none;">6Together9</a>';
    panel.appendChild(credit);

    document.body.appendChild(panel);
  }

  window.addEventListener("message", ({ source, data }) => {
    if (source !== window || !data || data.prefix !== "DISCORD_QUEST_COMPLETER")
      return;

    if (data.type === "QUEST_LIST") {
      questStateCache.clear();
      data.data.forEach((q) => questStateCache.set(q.id, q));

      // Auto-expand the panel the moment quests are detected, so progress
      // is visible immediately instead of requiring a manual click on the
      // arrow button first.
      if (!isPanelExpanded && data.data.length > 0) {
        isPanelExpanded = true;
        if (expandButtonReference)
          expandButtonReference.style.transform = "rotate(180deg)";
        createExpandedPanel();
      }

      const listContainer = document.getElementById("DiscordQuestList");
      if (listContainer) {
        listContainer.innerHTML = "";
        data.data.forEach((q) => updateQuestItemUI(listContainer, q));
      }
    } else if (data.type === "QUEST_UPDATE") {
      questStateCache.set(data.data.id, data.data);
      const listContainer = document.getElementById("DiscordQuestList");
      if (listContainer) updateQuestItemUI(listContainer, data.data);
    } else if (data.type === "RUN_STATE") {
      runState = data.data.state === "completed" ? "idle" : data.data.state;
      applyRunStateToUI();
      notifyBackgroundRunState(data.data.state);
      uiLog(`Run state changed to "${data.data.state}".`);
    }
  });

  function updateQuestItemUI(container, quest) {
    let item = document.getElementById(`quest-item-${quest.id}`);

    if (!item) {
      item = document.createElement("div");
      item.id = `quest-item-${quest.id}`;
      item.style.cssText = STYLES.questItem;
      item.innerHTML = `
        <span style="${STYLES.questName}" title="${quest.name}">${quest.name}</span>
        <span id="quest-progress-${quest.id}" style="${STYLES.questProgress}"></span>
      `;
      container.appendChild(item);
    }

    const progressSpan = item.querySelector(`#quest-progress-${quest.id}`);
    if (progressSpan) {
      const meta =
        STATUS_META[quest.status] ||
        (quest.completed ? STATUS_META.COMPLETED : STATUS_META.QUEUED);
      const text =
        quest.status === "COMPLETED" || quest.status === "SKIPPED"
          ? meta.label
          : `${meta.label} - ${quest.progress}/${quest.target}`;

      progressSpan.textContent = text;
      progressSpan.style.color = meta.color;
      item.style.opacity = quest.completed ? "0.6" : "1";
    }
  }

  function removeElements() {
    const existingButton = document.getElementById("DiscordQuestButton");
    if (existingButton) existingButton.remove();

    const existingPanel = document.getElementById("DiscordQuestPanel");
    if (existingPanel) existingPanel.remove();

    elements = null;
  }

  function togglePanel() {
    isPanelExpanded = !isPanelExpanded;
    if (expandButtonReference) {
      expandButtonReference.style.transform = isPanelExpanded
        ? "rotate(180deg)"
        : "rotate(0deg)";
    }

    if (isPanelExpanded) {
      createExpandedPanel();
    } else {
      const panel = document.getElementById("DiscordQuestPanel");
      if (panel) panel.remove();
    }
  }

  function init() {
    loadConcurrencySetting(() => {
      createQuestButton();
    });

    let lastUrl = window.location.href;
    new MutationObserver(() => {
      const currentUrl = window.location.href;
      if (currentUrl !== lastUrl) {
        lastUrl = currentUrl;
        createQuestButton();
      }
    }).observe(document.body, {
      childList: true,
      subtree: true,
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
