<a href="https://la6su.github.io/AR-Robo/"><img src="docs/images/cover.png" width="100%" alt="AR-Robo — Draw a character. Animate it. See it on a real marker."></a>

<p align="center">
  <strong><a href="https://la6su.github.io/AR-Robo/">Try AR on your phone</a></strong> &nbsp; · &nbsp;
  <a href="https://la6su.github.io/AR-Robo/?demo=1">Watch without a camera</a> &nbsp; · &nbsp;
  <a href="https://la6su.github.io/AR-Robo/tracker.html?partial=1">Tracker lab</a> &nbsp; · &nbsp;
  <a href="https://la6su.github.io/AR-Robo/studio/?sample=ray">Lumo Studio</a> &nbsp; · &nbsp;
  <a href="README.ru.md">Русский</a>
</p>

**AR-Robo** tracks a printed AprilTag in the browser and places an animated Three.js model on it. The demo starts with Ray, a hand-drawn stingray. Move the marker, tilt it, or cover one edge and watch how Ray follows.

<table>
<tr>
<td width="50%"><a href="https://la6su.github.io/AR-Robo/tracker.html?partial=1"><img src="docs/images/partial-tracking.gif" width="100%" alt="The robot follows a turning tag as a mask briefly covers its right half"></a></td>
<td width="50%"><a href="https://la6su.github.io/AR-Robo/?demo=1"><img src="docs/images/ray-tracking.gif" width="100%" alt="Ray flaps its fins above a moving marker on a dark grid"></a></td>
</tr>
<tr>
<td valign="top"><strong>Tracker lab</strong><br>The orange box marks the search area. The dotted purple outline shows where the tracker estimates a partly hidden tag.</td>
<td valign="top"><strong>Ray in AR</strong><br>The drawing keeps its original colors and outline. A skeleton animates the fins and tail while the tracker moves the entire model.</td>
</tr>
</table>

Both loops use a simulated camera. The detector receives pixels and estimates the pose for each frame. [Run the same demo live](https://la6su.github.io/AR-Robo/?demo=1).

## Try it on your phone

<table>
<tr>
<td align="center" width="44%"><strong>1 · Open on your phone</strong><br><a href="https://la6su.github.io/AR-Robo/"><img src="lab/phone.svg" width="185" alt="QR code for the AR-Robo demo"></a></td>
<td align="center" width="56%"><strong>2 · Point at this marker</strong><br><a href="https://la6su.github.io/AR-Robo/studio/marker.html"><img src="lab/tag36h11-0.svg" width="288" alt="AprilTag 36h11, ID 0. Keep all four corners visible for the first detection."></a></td>
</tr>
</table>

1. Leave this page open on a second screen. Scan the **QR code** or [open the demo](https://la6su.github.io/AR-Robo/) on your phone.
2. Tap **Start camera** and allow camera access. Aim at the **AprilTag** on the right, with all four corners in view. [Enlarge the marker](https://la6su.github.io/AR-Robo/studio/marker.html) if needed.
3. Switch between **Flat** and **Upright** to change how Ray sits on the marker. Tap **×** to stop the camera.

**One screen?** [Print the A4 sheet with both codes](docs/AR-Robo-marker.pdf) or [download the SVG](lab/tag36h11-0.svg). Print at 100% and check that the black square measures 80 mm across. Leave the white margin intact.

The demo processes video on your device and requests no audio. It needs no account, API key, or installation. Use a current browser with WebGL 2, WebAssembly SIMD and OffscreenCanvas. If an in-app browser blocks the camera, open the link in Safari or Chrome.

## From sketch to animation

<a href="https://la6su.github.io/AR-Robo/studio/?sample=ray"><img src="results/studio/rigged/studio.png" width="100%" alt="Lumo Studio with the original turquoise stingray, animation timeline, five clips and model library"></a>

**Lumo Studio** lets you draw a character, load a GLB, or experiment with the included models. The phone demo is in English. The full studio, tracker controls and research notes are in Russian.

| Try it | What to look for |
| --- | --- |
| [Inspect Ray’s joints](https://la6su.github.io/AR-Robo/studio/?draw=rigged) | Toggle **Суставы** to see how the joints map to the original drawing. Adjust the depth slider and compare the mesh. |
| [Draw your own](https://la6su.github.io/AR-Robo/studio/?draw) | Make one closed silhouette on a light background. Pick a motion and press **В студию** to open the result in 3D. |
| [Try the rocket](https://la6su.github.io/AR-Robo/studio/?sample=flight) | Play the animation and inspect the two exhaust flames. Each has its own animation track. |
| [Import a GLB](https://la6su.github.io/AR-Robo/studio/) | Choose **Загрузить**. Embedded clips appear in the animation list. Static meshes get simple whole-object motions. |

[Ray GLB](results/studio/rigged/ray.glb) · [Swimming clip](results/studio/rigged/swim.mp4) · [Rig overlay](results/studio/rigged/map.png) · [Rocket GLB](results/studio/vision/flight-fit.glb) · [Robot GLB](results/studio/Bip.glb)

The drawing tool builds a textured mesh from the contour. An optional vision model can suggest parts, depth and joints. The [rig builder](src/studio/rig.js) fits those points to the silhouette, assigns skin weights and generates animation clips. Ray ships with [saved joint data](lab/studio/sketch-rig.json), so you can explore the full example offline after cloning.

## How tracking works

- **Detect.** [AprilTag 3 in WebAssembly](src/bridge.c) runs in a [Web Worker](lab/worker.js). The tracker searches for tag36h11, ID 0, then narrows the search around the previous corners.
- **Estimate pose.** The [pose solver](lab/tracker.js) compares candidate poses by reprojection error. You can supply calibrated intrinsics or let the app estimate focal length.
- **Bridge short gaps.** [Optical flow](lab/flow.js) and [visible tag edges](lab/partial.js) help during partial occlusion. If measurements disappear, the model briefly follows the predicted pose and fades. A fresh detection brings it back with a [smooth correction](src/studio/recovery.js).
- **Measure continuity.** The [tracker lab](https://la6su.github.io/AR-Robo/tracker.html?partial=1) separates uninterrupted ID reads from held poses. Choose **Полметки** to mask half the tag or **За край** to move it halfway out of frame. **Сохранить замеры** exports a JSON trace.

<details>
<summary><strong>Run the detector on one frame</strong></summary>

Save this example as `tracker-example.mjs` in the repository root and run `node tracker-example.mjs`. It uses a generated frame, so it works without a camera.

```js
import { createTracker } from './lab/tracker.js'
import { frame } from './lab/fixtures.js'

const tracker = await createTracker({ id: 0, size: 0.08 })
const { gray, width, height } = frame(0, 160)
const { hit } = tracker.track({ gray, width, height })

if (hit) {
  console.log(hit.id, hit.corners)
  console.log(hit.pose.R, hit.pose.t, hit.pose.rms)
}
```

The input is one byte of luminance per pixel. The size is the black square’s edge in metres. The pose contains a rotation matrix, translation in metres and RMS reprojection error in pixels. Reuse the tracker across frames for adaptive search.

</details>

### What we measured

The [ZET webcam experiment](results/studio/rigged/zet-fast-return-live.md) used 80 passes of a moving marker on a monitor, Yandex Browser and a 1280 × 720 stream at 30 fps. The camera saw the source marker, the displayed video and Ray in the same shot.

| Optical measurement | Median | p95 | Valid passes |
| --- | ---: | ---: | ---: |
| Marker motion → displayed camera video | 107.6 ms | 128.5 ms | 80 |
| Marker motion → Ray on screen | 159.1 ms | 193.1 ms | 78 |
| Ray’s lag behind the displayed marker after occlusion | 51.0 ms | 79.1 ms | 78 |

These timings describe this desktop setup. Phone latency depends on the camera, browser and display. In two passes Ray faded out before the measurement point, so those timings were excluded. [Raw measurements](results/studio/rigged/fast-return-live-yandex-1798644846416.json) · [Research log in Russian](README.ru.md)

## Run locally

Node.js 22 or later can serve the checked-in browser bundles.

```sh
git clone https://github.com/la6su/AR-Robo.git
cd AR-Robo
npm start
```

Open [the English demo](http://127.0.0.1:8079/demo.html), [the tracker](http://127.0.0.1:8079/?partial=1) or [Lumo Studio](http://127.0.0.1:8079/studio/?sample=ray). The server binds to loopback. For a phone, use the [hosted HTTPS demo](https://la6su.github.io/AR-Robo/).

**Optional AI setup.** Copy [`.env.example`](.env.example) to `.env`, set your provider and model, and run `npm run start:configured` instead of `npm start`. Keep credentials on your local server. GitHub Pages serves static files only. Generating with AI sends the prompt and any selected drawing to the provider you choose.

<details>
<summary><strong>Rebuild, test and prepare the static site</strong></summary>

```sh
npm ci
npm run build:studio
npm test
npm run setup:studio:browser
npm run test:studio:browser
npm run test:pages
npm run build:pages
```

The Pages build prints the path to a fresh directory under `.work/`. Its contents are served from the root of `gh-pages`. The browser tests use generated camera frames and a mock provider. To replay the recorded recovery experiment, run `npm run bench:fast-return:live`.

</details>

## Acknowledgements

Built with [AprilTag](https://github.com/AprilRobotics/apriltag), [Three.js](https://github.com/mrdoob/three.js), [Lucide](https://lucide.dev/) and [Onest](lab/studio/onest-license.txt). Vendor notices are included under [lab/vendor](lab/vendor) and [lab/studio](lab/studio).
