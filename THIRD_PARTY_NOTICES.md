# Third-party notices

## Upstream application

MinuteShelf began as a derivative of [clawd-scribe](https://github.com/clawdbotatg/clawd-scribe), licensed under MIT. Its copyright notice is retained in [LICENSE](LICENSE). The import recorded by this project is commit `8d048f7034b8ff75b04640f48cf0c4f569b3c274`.

The public source tree contains the current recorder, archive, and analysis implementation. Historical local diagnostics and unused upstream calendar/browser tools are not part of this publication.

## Optional downloaded runtimes

The Git repository does not include downloaded Node.js or Codex binaries. Explicit fetch scripts verify the versions and hashes in `tools/node-runtime.lock.json` and `tools/codex-runtime.lock.json`. Building a standalone app copies the accompanying Node LICENSE and Codex LICENSE/NOTICE into the app bundle. Retain those files when redistributing a build.

Claude Code, Python/MLX packages, Ollama, and model weights are installed or configured separately. They have their own licenses, terms, and hardware requirements. This repository's MIT license does not relicense those components or grant access to an AI provider's services.

## Speech models downloaded by the app

The app does not ship model weights. When you choose **Install / Update Local STT…**, it downloads the pinned revision of the selected model from Hugging Face:

| Option | Model repository | Pinned revision | License |
| --- | --- | --- | --- |
| Local Qwen3-ASR (Neural Engine), default | `raymondchins/qwen3-asr-1.7b-coreml-ane` | `259f0681bd2c2b18a3e3088c58e5c5ea641207b5` (`tools/local-speech-model.lock.json`) | Apache-2.0, as recorded in the lock file |
| Local Qwen3-ASR (MLX) | `mlx-community/Qwen3-ASR-1.7B-4bit` | `78a389c776a5483b2d0d4ea5494e11012e0d6159` (`tools/local-asr.py`) | See the model repository |

Each model's own license and terms apply to its weights. The Neural Engine model is a Core ML conversion of Qwen3-ASR-1.7B; check the model repository for the terms of the original weights before you redistribute a downloaded copy.

## Apple frameworks and artwork

ScreenCaptureKit, AVFoundation, AppKit, Vision, and other Apple system frameworks remain subject to Apple's terms. They are not redistributed as open-source components of this repository.

The included MinuteShelf icon originated as generated artwork for this project under its earlier Meeting Archive name. Public UI screenshots use synthetic content; the diagram is editable SVG. See [asset provenance and reproduction](docs/assets/README.md).
