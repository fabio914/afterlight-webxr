# Afterlight WebXR

> **Unofficial personal project.** Not affiliated with, endorsed by, or connected to the
> demo's authors. This repository contains none of the demo's code or art.

A WebXR wrapper for the browser demo
[Afterlight · Piscine des Ormes](https://afterlight-piscine-des-ormes.openai.chatgpt.site),
so it can be walked through on Apple Vision Pro (or any WebXR headset).

Nothing from the demo is in this repo. `server.mjs` is a small HTTPS proxy that fetches the
original site, caches it in `cache/`, and changes two things on the way out:

* `index.html` also loads `/xr/xr.js` (our WebXR driver).
* `assets/index-*.js` always exposes the demo's own debug hook (`window.afterlight`,
  which the original only publishes with `?qa`).

`public/xr.js` then runs the demo's real render pipeline (baked GI, light shafts,
reflections, TAA, exposure, bloom) **once per eye** with the headset pose and projection,
and blits each result into the XR framebuffer. Each eye keeps its own TAA history.
Bodycam distortion, chromatic fringe and motion blur are turned off in VR.

The demo's code and art belong to its authors. The proxy is meant to run on your own machine for
your own headset: don't host it publicly, and don't commit or share `cache/` or snapshot archives.

## Run

```sh
node server.mjs          # Node 17+, no dependencies
```

On first run it makes a self-signed certificate (`certs/`) for this Mac's LAN IP. WebXR needs HTTPS.

On the Vision Pro, open `https://<mac-ip>:8443/` in Safari, accept the certificate warning
(Show Details → visit this website), wait for the pool to load, then tap **Enter VR**.
If macOS asks whether `node` may accept incoming connections, allow it.

If Safari won't accept the warning, install the certificate instead: open
`https://<mac-ip>:8443/xr/cert.pem`, install the profile in Settings, then enable it under
General → About → Certificate Trust Settings.

## Controls in VR

With **hand tracking** (Safari asks for permission when you enter VR). visionOS hides your real
hands once a page uses hand tracking, so the page draws stand-in hands from the tracked joints.

| Gesture (back of the hand facing you) | Action |
|---|---|
| Right hand: point at the floor | A ring appears where you'd land (it won't go through walls or up tall steps) |
| Right hand: pinch | Teleport to the ring |
| Left hand: pinch | Flashlight |

Gestures only count while the back of your hand faces you. With your palm towards you,
visionOS shows its home/exit control, and the page ignores the pinch so it can't clash.
The aiming ray runs from your shoulder through your palm, so it doesn't move while you pinch.

Without hand tracking:

| Input | Action |
|---|---|
| Look + pinch and hold, push hand forward/back | Walk (relative to where you look) |
| While pinching, flick hand left/right | Snap turn 30° |
| Quick pinch | Flashlight |
| Tracked controller (left stick / right stick / right trigger) | Walk / snap turn / flashlight |
| Bluetooth gamepad (left stick, right stick, A or R2, L3 or L2) | Walk, snap turn, flashlight, hurry |

The virtual floor sits on your real floor (WebXR `local-floor`), so you're your real height, seated or standing.
Add `?xrheight=standing` to force the demo's 1.58 m eye height instead.
Walking around physically isn't collision-checked (each teleport re-centres you).

## Tuning

The bar under the scene sets:

* **Quality**: the demo's preset (ray-march steps, reflection resolution). Performance caps
  each eye at ~0.98 MP, Balanced at 3.7 MP.
* **Target**: with a frame rate picked (default 45 fps), the per-eye resolution adjusts itself
  every 1.5 s, between 0.3 MP and **Max per eye**. "Fixed res" renders at Max per eye.

URL parameters do the same: `?xrq=balanced&xrfps=45&xrpx=1.8`.

The flashlight's shadow map and bounced light are computed once per frame and shared by both eyes.
The demo's own settings panel (Light shafts, Reflections, Bounced light) still applies in VR, and
turning those off is the next biggest saving.

On Vision Pro (Dec 2026): Balanced at 1.2 MP ran at 18–27 fps; full resolution about 6 fps.

**Mode → Colour test** paints the left eye magenta and the right eye cyan without rendering,
to check the XR output path on its own.

Diagnostics from the headset (frame rate, GL errors, viewports) are posted to the server and
printed in its terminal as `[headset] …`. Debug from the Mac with Safari → Develop → (Vision Pro) → the page. `[xr]` logs show the
eye viewport and the render size.

## Snapshot: keeping a working version

The proxy caches every file it fetches in `cache/`, and the original site gets redeployed often.
The patches here match the build listed in [`snapshot-manifest.json`](snapshot-manifest.json)
(file names and SHA-256 hashes only, no content). To keep that build working:

```sh
node tools/snapshot.mjs verify            # does ./cache match the manifest?
node tools/snapshot.mjs pack              # archive ./cache to snapshots/afterlight-<date>.tar.gz
node tools/snapshot.mjs restore <archive> # bring an archive back into ./cache
OFFLINE=1 node server.mjs                 # serve only the snapshot; never contact the site
```

Keep archives private (they contain the demo's files). One page load through the proxy fetches
everything the demo needs: an offline run with a VR session served all 166 requests from the snapshot.

To move to a newer build of the site: `rm -rf cache`, restart without `OFFLINE`, load the page,
check that it still works (the server warns if a patch no longer matches), then
`node tools/snapshot.mjs manifest` and commit the new manifest.

## Smoke test (desktop, fake headset)

`test/fake-xr.js` fakes a two-eye WebXR device and a scripted pinch; `test/smoke.mjs` drives
Chrome through enter VR → walk → capture both eyes → exit:

```sh
npm i playwright-core@1.35.1 --prefix /tmp/pw
node test/smoke.mjs /tmp/pw/node_modules/playwright-core /tmp
```

## License

The code in this repository is under the [MIT License](LICENSE). It covers only this project's
own files. The Afterlight demo that the proxy loads, and everything in `cache/` or a snapshot
archive, belongs to its authors and is not covered by this license.
