# Comparison video

Choose the runs in the order you want them shown, then open **Export video**. The dialog starts with the longest consecutive range graded for every selected model. A completed comparison starts with the entire pack.

1. Pick a completed range or enter inclusive first and last question numbers. A single question is valid. Pass, fail and token-limit outcomes count as graded. A pending, running or errored question inside the range prevents export. Use **Refresh grades** to include results received since you opened the preview.
2. Choose Korean, English or both. For two files, switch languages above the preview to inspect each version. Check the model labels and question titles before sharing. The video omits raw answers, server addresses, credentials and grading logs.
3. Click the preview or press Play to start or pause. Drag the timeline to inspect individual frames and use the end button to see the summary. The preview draws the exact comparison frames used for encoding. The encoded file also undergoes JPEG and H.264 compression.
4. Choose **Export video**. Automatic saving creates unique filenames in the application's local data folder under `Exports`. Turn it off to choose each destination. The header shows the language and export progress. Press that button again to cancel. A previously completed language file stays available if you cancel the second one.

The default is 40 seconds at 1920 × 1080 and 30 frames per second. Set a whole number of seconds to change the duration. The minimum accommodates 26 opening frames, 98 closing frames and at least one frame per selected question. For a large pack the dialog increases the initial duration if needed. A separate canvas renders the selected snapshot, so changing the viewer's position or continuing a benchmark will not alter the export. Preview and export make no model requests and use no screen capture or external video service.

## Reading the comparison

Each row stays in place. A clip retains its original question numbers and shows the selected interval in the header. The progress counter starts at zero. The percentage divides correct questions by the number of questions in the selected interval. For a multi-attempt score, the token gauge sums the per-question means. An asterisk marks a sum with missing reports. A dash indicates an unavailable count.

The animation interpolates reported token counts. Playback time is independent of model generation speed. In the original 200-question, 40-second comparison each question receives at least four frames. Remaining time depends on token count, differences in verdicts and any emphasis specified by the record. Category rows preserve the order of the pack, including repeated categories. The same renderer drives the viewer, preview and video. Fonts come from the local Segoe UI, Noto Sans KR and Malgun Gothic families, in that order, followed by the system sans-serif fallback.

## Using a separate encoder

Preview works without FFmpeg. A build that omits the bundled encoder looks for `ffmpeg.exe` in absolute directories on the user's `PATH`. Install a trusted [FFmpeg build](https://ffmpeg.org/download.html) with libx264 support, add the directory containing `ffmpeg.exe` to `PATH` and restart Truth Benchmark. A bundled executable always takes priority. If it fails its integrity check, repair that installation before exporting.

## Public Windows x64 package

If the encoder is missing, choose **Get FFmpeg** in the video window. The public edition downloads the pinned wheel from PyPI and the license from the FFmpeg repository. It checks the archive, executable and license against pinned hashes. The encoder stays under the public app data directory in `video`. A system FFmpeg on PATH with libx264 also works. Saving reports each finished file's size in decimal MB.

## Private Windows x64 builds

Run `python scripts/prepare_video.py` from the project root to stage the bundled encoder separately. The script uses the Python standard library and verifies SHA-256 digests. It reuses a matching local binary or extracts the single executable from the pinned [imageio-ffmpeg 0.8.1 wheel](https://pypi.org/project/imageio-ffmpeg/0.8.1/). The first run also downloads the pinned GPL text. Once staged, video export runs offline without a system FFmpeg or Python installation.

The WebView transfers one JPEG frame at a time as raw bytes. The native command accepts only the destination approved by the native save operation. A fresh export ID and a sequential frame number identify every frame. The encoder writes a temporary file in the destination folder. The final path is updated only after the requested number of frames and a successful encoder exit. The 40-second default exports 1,200 frames.

The bundled [FFmpeg](https://ffmpeg.org/) 9.0.2 essentials build from [gyan.dev](https://www.gyan.dev/ffmpeg/builds/) uses libx264, H.264, CRF 16, 4:2:0, BT.709 and MP4 fast start. The command line and executable digest are pinned in `src-tauri/src/video.rs`. Update that digest and the preparation script together when changing builds.

## Redistribution

The encoder has its own [GPLv3 terms](https://www.gnu.org/licenses/gpl-3.0.html). Include `resources/video/NOTICE.txt` and `resources/video/COPYING.GPLv3` with the binary. Before distributing an installer, provide the complete corresponding source for the exact shipped build, including the linked components and build scripts, in accordance with GPLv3 section 6. The preparation script stages the executable and notices only. The upstream project links in the notice identify provenance and do not supply the complete corresponding source package.