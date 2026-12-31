<p align="center">
  <img src="./extension/icons/128.png" width="80" height="80" alt="FreedomTTV shield">
</p>

<h1 align="center">FreedomTTV</h1>

<p align="center">
  ⚠️ <strong>Backup streams can be less reliable when you’re signed out of Twitch.</strong><br>
  If you see a still image during ad breaks, try <a href="#watching-while-signed-out">signing in</a>.
  Brave users should also check <a href="#other-ad-blockers">Brave Shields</a>.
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

## Watching while signed out

You can use FreedomTTV without a Twitch account. In some signed-out Chrome sessions, every backup stream we checked for the main player also contained ads. With **Live VOD fallback** off and **Hide and mute remaining ads** on, you may see the last live frame and hear no audio until the break ends.

If this happens, try signing in to Twitch and refreshing the stream. This helped in a Chrome test, but signing in doesn’t guarantee a clean stream. FreedomTTV requests backups without sending your Twitch login credentials.

To stay signed out, leave **Live VOD fallback** on. When a recording is available, it can keep the broadcast playing a little behind live. If the browser blocks autoplay, click **Start recording** on the player to play the delayed stream. This does not save video to disk.

## Playback during a break

**On screen** shows the resolution decoded by the visible player. **Selected** shows the playlist quality and **Twitch source** shows the original request. A 1440p HEVC stream can temporarily play a delayed 1080p AVC recording or a lower-resolution live preview. The original quality can return once the break ends.

When several backup profiles return ads or a compatible HEVC stream is unavailable, FreedomTTV can prepare the current recording and its playlist while the live player continues. Recording video downloads wait until fallback is needed. If the preview pauses briefly, the last verified frame can stay visible with sound muted.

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

### Reading a report

`methods.main` and `methods.secondary` summarize each player’s results. A `fresh` check requests a new playback grant. An `active` check refreshes a backup that already passed validation. Match `feed` and `sessionId` to follow that backup through selection, segment requests and subsequent checks.

FreedomTTV tries up to six profiles. If none works, it retries a pair after six seconds, then checks up to two profiles every 20 seconds while the break continues. If all six profiles and the early retry repeatedly return stitched ads, later checks rotate one profile at a time. Rate limits can extend the wait. A successful backup at a lower resolution can still play. Rejected sessions are discarded.

Use `roll` to compare explicit preroll and midroll tags. `unmarkedAdOnly` means the roll type is unknown. `seq` and `liveSeq` are the media and Twitch live sequence numbers. `adMs` totals the durations of identified ads in that playlist window. Consecutive windows overlap, so adding these values overstates the break length. `durationsMs` and `newSegments` cover the last 128 segments at most. `sameAsPrimary` and `sameAsLastFresh` compare the final segment path and host, ignoring query parameters. Two matching paths can still deliver different content.

A clean response can lose to a better resolution. Compare `selected`, any `segment` responses and the visible playback samples. A successful prefetch can also count as delivery once the same stream and quality list the segment as live media.

## Updates

When a new version is available, click the **update link** in the popup to review the [release](https://github.com/How-e/FreedomTTV/releases). To install it, extract the extension ZIP into the same folder, click **Reload** on the extensions page and refresh Twitch.

**Settings** lets you check now or turn off daily checks. No GitHub account is required. Nothing installs automatically.

## License

FreedomTTV uses the [MIT License](LICENSE). The bundled [hls.js](extension/vendor/hls.LICENSE.txt) library uses [Apache 2.0](extension/vendor/Apache-2.0.txt).
