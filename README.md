<p align="center">
  <img src="./extension/icons/128.png" width="80" height="80" alt="FreedomTTV shield">
</p>

<h1 align="center">FreedomTTV</h1>

<p align="center">
  ⚠️ <strong>Brave Shields can prevent FreedomTTV from loading a backup stream.</strong>
  See&nbsp;<a href="#other-ad-blockers">Other&nbsp;ad&nbsp;blockers</a>.
</p>

<p align="center">Block Twitch ads and customize your stream layout in Brave, Chrome and Edge.</p>

<p align="center">
  <a href="#install"><strong>Install</strong></a> ·
  <a href="#updates">Updates</a> ·
  <a href="./CONTRIBUTING.md">Contribute</a>
</p>

<p align="center">
  <img src="./assets/preview.png" width="840" alt="FreedomTTV showing live playback, channel controls and Twitch layout settings with sample activity">
</p>

## What it does

- **Keep watching.** FreedomTTV looks for a clean live feed during ad breaks. Live VOD fallback can play the current broadcast a little behind live.
- **Choose who to support.** Allow ads on individual channels or pause blocking in one tab.
- **Clear the screen.** Hide display ads, overlays, the sidebar, chat or featured streams.

Playback goes directly to Twitch and its delivery networks. Settings and counters stay in your browser. No proxy or analytics. Some ads may still appear.

## Install

1. Open the [latest release](https://github.com/How-e/FreedomTTV/releases/latest), download the `FreedomTTV-*.zip` file under **Assets** and extract it.
2. Open your browser’s extensions page and enable **Developer mode**.
3. Choose **Load unpacked**, select the extracted folder containing `manifest.json` and refresh Twitch.

## Other ad blockers

**Brave Shields** can interfere with backup streams when **Trackers & ads blocking** is set to **Aggressive**. If FreedomTTV hides and mutes ad breaks instead of switching streams, try one of these options and reload Twitch.

- **Keep Aggressive blocking elsewhere.** On Twitch, click the lion icon in the address bar and turn off Shields for Twitch only. This also turns off other Shields protections on Twitch.
- **Keep Shields on.** Open **Settings → Shields** in Brave and set **Trackers & ads blocking** to **Standard** globally. This changes the default for all sites. Switching to Standard on Twitch alone may not be enough.

**uBlock Origin Lite** worked alongside FreedomTTV in our tests. You can leave it enabled.

## Testing a midroll

Open **Settings and diagnostics** on the channel and click **Start midroll test** before the break. To isolate live replacement, turn off **Live VOD fallback** first. Leave the tab visible until the original stream has played for another 30 seconds. Click **Stop test**, then **Save report** before reloading or closing the tab.

- Compare `playbackSeconds` with `swapTransitions`. A selected playlist can take time to reach the screen.
- In `probes`, match each start and result by feed number and attempt ID. The report includes the profile, request stage, timing in milliseconds, HTTP status when available, rejection reason and retry delays. A network failure alone cannot identify what blocked a request.
- `secondary` records the other players' playlists and decisions. Video samples include the fallback settings, preview state, last preview loss, and the reason the player was covered or released.
- Reports stay in the tab until saved. They omit channel names, playback URLs, grants and raw error text. Long tests retain the most recent events and flag discarded entries. The extension separately remembers one successful full-quality profile name locally for the next search across channels.

### Reading a 0.6.2 report

`methods.main` and `methods.secondary` summarize the outcomes for each player. For an individual attempt, match `feed` and `id` in `probes`. Follow `sessionId` on that feed across attempts. The numbers are local identifiers, and the same session can offer several heights.

| Method | What was checked |
|---|---|
| `fresh` | A new playback grant and master playlist |
| `retained` | A new media playlist from a session that previously had ads |
| `lower` | The next smaller compatible resolution from the same master |
| `secondary` | A lower feed that was recently clean in the same player worker |
| `active` | A refresh of the selected backup |

The first search can try all six profiles. Subsequent pairs share the existing retry budget. FreedomTTV keeps up to two ad-bearing sessions for rechecks, each eligible for up to nine retries within 150 seconds. It verifies the current playlist before switching. Secondary checks require a previously clean rendition on the same channel within 90 seconds and a matching codec and container. If no feed qualifies, `noEligiblePeer` records the reason. A player in a separate worker can still appear in the secondary diagnostics and provide a visible preview.

Use `roll` to compare explicit preroll and midroll tags. `unmarkedAdOnly` means the roll type is unknown. `seq` and `liveSeq` are the media and Twitch live sequence numbers. `adMs` totals the durations of identified ads in that playlist window. Consecutive windows overlap, so adding these values overstates the break length. `durationsMs` and `newSegments` cover the last 128 segments at most. `sameAsPrimary` and `sameAsLastFresh` compare the final segment path and host, ignoring query parameters. Two matching paths can still deliver different content.

A clean response can lose to a better resolution. Follow `selected`, then `segment` and the visible playback samples to check whether a replacement actually played.

## Updates

When a new version is available, click the **update link** in the popup to review the [release](https://github.com/How-e/FreedomTTV/releases). To install it, extract the extension ZIP into the same folder, click **Reload** on the extensions page and refresh Twitch.

**Settings** lets you check now or turn off daily checks. No GitHub account is required. Nothing installs automatically.

## License

FreedomTTV uses the [MIT License](LICENSE). The bundled [hls.js](extension/vendor/hls.LICENSE.txt) library uses [Apache 2.0](extension/vendor/Apache-2.0.txt).
