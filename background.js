// Tracks which tabs currently have an active (running/paused) quest run,
// so a duplicate "executeQuestCode" request never injects a second loop.
const executingTabs = new Set();

chrome.runtime.onInstalled.addListener(() => {
  console.info("[Discord Auto Quest] Extension installed");
});

chrome.tabs.onRemoved.addListener((tabId) => {
  executingTabs.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  // A fresh page load resets the page's own __autoQuestState, so drop
  // any stale "running" bookkeeping we might still be holding onto.
  if (changeInfo.status === "loading") {
    executingTabs.delete(tabId);
  }
});

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  switch (request.action) {
    case "getVersion": {
      const manifest = chrome.runtime.getManifest();
      sendResponse({ version: manifest.version });
      return false;
    }

    case "executeQuestCode": {
      const tabId = sender.tab?.id;
      if (!tabId) {
        sendResponse({ success: false, error: "No tab ID found" });
        return false;
      }

      if (executingTabs.has(tabId)) {
        sendResponse({
          success: false,
          alreadyRunning: true,
          error: "A quest run is already in progress for this tab",
        });
        return false;
      }

      executingTabs.add(tabId);

      injectQuestCode(tabId, request.concurrency)
        .then(() => sendResponse({ success: true }))
        .catch((error) => {
          executingTabs.delete(tabId);
          console.error(
            "[Discord Auto Quest] Error injecting quest code:",
            error,
          );
          sendResponse({ success: false, error: error.message });
        });

      return true;
    }

    case "questRunState": {
      const tabId = sender.tab?.id;
      if (tabId) {
        if (
          request.state === "running" ||
          request.state === "paused" ||
          request.state === "starting"
        ) {
          executingTabs.add(tabId);
        } else {
          executingTabs.delete(tabId);
        }
      }
      return false;
    }

    default:
      return false;
  }
});

async function injectQuestCode(tabId, concurrency) {
  const manifest = chrome.runtime.getManifest();

  await chrome.scripting.executeScript({
    target: { tabId },
    func: (version, concurrency) => {
      window.__QUEST_VERSION = version;
      // Read by quest-code.js's resolveConcurrency() - a number caps the
      // total parallel quests (shared across the video and game/stream
      // pools), "all" means uncapped.
      window.__QUEST_CONCURRENCY = concurrency;
    },
    args: [manifest.version, concurrency ?? null],
    world: "MAIN",
  });

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["quest-code.js"],
    world: "MAIN",
  });
}
