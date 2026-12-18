<img width=100% src="./assets/banner.png" alt="header"/>

# Discord Web Auto Quest Extension

<img align="right" src="./assets/icon.png" width=200 alt="Discord Auto Quest Extension logo">

Extension that automatically completes Discord quests. No more manually watching videos or playing games - just click a button and let it run quests one by one automatically and work for all device.

Original Source from [**aamiaa**](https://gist.github.com/aamiaa/204cd9d42013ded9faf646fae7f89fbb) 🌸

> [!NOTE]
> Join Discord ID Server Support: https://discord.gg/HbZEEuj4KJ

> [!IMPORTANT]
> **25/04/2026**
> Extension is now working normally. Thanks you~ 💝

> [!CAUTION]
> As of August 26th 2026, Discord has started suspending quest access of people caught automating quest completion.
> Some users have received the following system message:
>
> <img width="1500" height="272" alt="image" src="https://i.imgur.com/XVvjcvD.png" />
>
> Use the script at your own risk.

## What it does

This extension hooks into Discord's quest system and automatically completes the requirements for your active quests, running up to 3 at a time with retry/backoff on rate limits. It works with:

- Video watching quests (WATCH_VIDEO, WATCH_VIDEO_ON_MOBILE)
- Desktop game playing (PLAY_ON_DESKTOP)
- Desktop streaming (STREAM_ON_DESKTOP)
- Activity playing (PLAY_ACTIVITY)

The extension spoofs your user-agent to make Discord think you're using the desktop app, which is required for some quest types to work properly. Quests that can't be completed cleanly (e.g. a streaming quest with nobody else in the voice channel) are automatically skipped instead of stalling the rest of the queue.

## Installation

1. Clone or download this repo
2. Open Chrome/Edge and go to `chrome://extensions/`
3. Toggle "Developer mode" on (top right corner)
4. Click "Load unpacked" and select the extension folder
5. You're done!

## How to use

1. Go to `https://discord.com/quest-home` in your browser
2. Accept quests if you haven't already
3. Look for the "Start All" button in the bottom right corner with a Symbol icon
4. Click it, then use the **Pause/Resume** and **Stop** buttons next to it to control the run
5. Check the browser console (F12) for structured, timestamped progress logs
6. Expand the panel (arrow button) to see per-quest status: Queued / Running / Completed / Skipped / Rate-limited

The extension automatically detects all your active quests and completes several at once (bounded concurrency) instead of one at a time. Clicking "Start All" again while a run is active is a no-op - it won't spawn duplicate loops.

## Requirements

- Chrome or any Chromium-based browser (Edge, Brave, etc.)
- A Discord account with quests available
- Accepted quests on the quest-home page

## How it works

The extension uses advanced techniques:

- **User-Agent override**: Modifies HTTP headers and navigator properties to mimic Discord desktop
- **Webpack module injection**: Hooks into Discord's internal stores (QuestsStore, RunningGameStore, etc.)
- **Bounded concurrency**: Runs up to 3 eligible quests in parallel via a small worker pool instead of 1-by-1 or unbounded `Promise.all`
- **Retry with backoff**: Automatically retries on HTTP 429 / transient errors using Discord's `retry_after` or exponential backoff
- **Stall/skip detection**: Quests that stop making progress (e.g. streaming quests with no one else in the voice channel) are auto-skipped so they never block the rest of the queue
- **Background-tab resilience**: Heartbeat/video-progress delays run through a Web Worker timer so throttled/unfocused tabs stay on schedule, with a plain-timer fallback
- **API spoofing**: Intercepts quest progress updates and sends fake data
- **Smart detection**: Filters quests by expiration and completion status

For streaming quests, you still need at least one other person in the voice channel - the extension can't fake that part, and will now skip the quest automatically instead of looping forever.

## Troubleshooting

**Button doesn't appear:**

- Make sure you're on `discord.com/quest-home`
- Refresh the page
- Check that the extension is enabled in `chrome://extensions/`

**Quest not completing:**

- Open the console (F12) and check for error messages
- Make sure you've accepted the quests first
- Some quest types work better in the actual Discord desktop app
- Try refreshing and running the code again

**User-Agent warnings:**

- The console might show warnings about user-agent detection - this is normal
- The extension uses multiple methods to override it, so it should still work

## Technical details

Built with Manifest V3. Uses:

- `declarativeNetRequest` for header modification
- Content scripts for quest page interaction and the Start/Pause/Stop control panel
- Background service worker for script injection, with a per-tab guard against duplicate runs
- Webpack module interception for Discord internals
- A bounded worker-pool for concurrent quest execution, exponential backoff for rate limits, and a Web Worker timer for background-tab resilience

## Mobile Version Supported (Android)

1. Download this Extension
2. **Download Lemur Browser:** [Download Lemur Browser on Play Store](https://play.google.com/store/apps/details?id=com.lemurbrowser.exts)
3. Open the browser and tap the **4 Squares Icon** (on the right side) → select **"Extensions"**.
4. Enable **Developer mode**, then tap **`+ (from .zip/crx/.user.js)`** and upload the extension file you just downloaded.
5. Open the Discord Quests Page: [Quest](https://discord.com/quest-home), accept at least one quest, select **"Playing on Desktop"**, and then **REFRESH**.
   - A **`Start All`** button should appear. Tap it and you're all set!
   - If it doesn't appear, try refreshing the quest page again.

**Notes:** This setup is optimized for mobile via Lemur Browser because of its Chrome extension support.

> [!WARNING]
> This is a tool for automating Discord quests. Use at your own risk and be aware of Discord's Terms of Service. I'm not responsible if your account gets flagged or banned.

> [!IMPORTANT]
> This repository is strictly for educational purposes and security research only. It is designed to demonstrate how web APIs and user-agent spoofing work in a browser environment. Any misuse of this tool is the sole responsibility of the user. The author does not condone any actions that violate third-party Terms of Service.
