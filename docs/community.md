# Community rankings · 1.4

[Public rankings](https://yunjingyu.github.io/TruthBenchmark-Results/) · [Collector and scoring](https://github.com/yunjingyu/TruthBenchmark-Results)

You can browse rankings without signing in. Select **Just view rankings** to skip the invitation. After a full run, **Continue → Connect GitHub → Submit this run** publishes only the result you review. An optional checkbox enrolls future runs. Earlier runs use the existing historical format and never report your current PC as their hardware.

**Request schedule** appears on the board, in saved runs and on the leaderboard. **Single** sends one question at a time. **Parallel ×4** allows up to four questions from the same run at once. **Independent ×3** starts three separate runs. The active count can fall as the queue drains. Each schedule has its own ranking group and filter. The number of attempts per question is a separate setting.

The model tree groups recognized quantization suffixes under the base model. Distilled models, model versions and named packs keep their labels. File hashes distinguish separate weight files when available. Unrecognized names stay as submitted.

For a local Basalt or Ogre server, the app can match a streaming request to one active slot. It checks the local server identity, model, prompt length, output limit and timing. When needed, the same local service renders and tokenizes the prompt to determine its length. Live slot values are display-only. Prefill stays pending if the server reports prompt time only at completion. Saved scores and leaderboard metrics use the completed response.

1. For automatic submissions open **Projects → Settings → GitHub → World rankings** and save. If necessary the app downloads a checksum-pinned portable GitHub CLI and opens GitHub device sign-in. Only enter the code on github.com/login/device. An existing authorized CLI account is reused.
2. A new full Truth 200 run uses the server model identifier for its public name. When available, the app reads engine settings, primary weight format and actual model files from a matching local server, and matches its GPU to the serving process. A matched manual profile overrides detection. Older opt-ins stay restricted to listed profiles. Metadata that is unavailable, including remote hardware, is not inferred from the client PC.
3. The first file check can take time. The app caches SHA-256 by path, size and modification time. For shards, it hashes the sorted newline-separated digests. File size is the sum of bytes. File bpw includes headers.
4. A public Gist records the session header at launch. Once all items finish, the app submits compressed per-question data and a GitHub issue linking the revision and checksum. A submission receipt is not a ranking guarantee. A stopped run does not submit partial answers. The public start header remains visible. Offline starts are marked for review. Pending submissions retry while the app runs. Turning off cancels queued submissions. Already public copies persist.

Only enable answer sharing if the generated final text can be published. The client omits GPQA answers, separate reasoning fields, prompts, local filenames, endpoints, API keys and raw extra options. Servers can mix private content into final answers. Check your server before opting in.

Select a model to see each run, move the question and attempt selectors, scrub answer text or regrade a shared final answer with the local grader. Select several models to compare. The 40-second replay is a presentation timeline. Per-answer scrubbing uses recorded samples. Missing counts stay blank. Use settings copies the sampling and schedule into the next new Truth 200 setup. Choose the server, model and matching engine options yourself. Check all settings before starting.

## 한국어

벤치 완료나 랭킹 진입 시 **확인 → GitHub 연동하기 → 이 기록 등록하기**로 한 건만 공개할 수 있습니다. 뒤늦게 등록한 기록에는 지금 쓰는 PC 사양을 소급 적용하지 않습니다. 안내를 건너뛰거나 다시 묻지 않도록 설정할 수 있습니다.

**프로젝트 → 설정 → GitHub 로그인 → 월드 랭킹 연동 → 설정 저장**으로 앞으로 시작할 Truth 200 전체 실행을 자동 등록합니다. GitHub CLI가 없으면 검증한 휴대용 버전을 준비합니다. 서버의 모델 ID에서 공개 이름을 가져옵니다. 로컬 서버에서 확인한 실행 GPU, 엔진 설정, 주 양자화 형식, 용량과 해시를 사용하며 알 수 없는 정보는 생략합니다. 수동 프로필은 자동 감지보다 우선합니다. 이전 버전의 연동 범위는 등록된 프로필로 유지됩니다.

참여 시 시작 정보부터 GitHub 계정과 함께 공개됩니다. 최종 답변 공개는 별도 선택입니다. 전송을 끄면 대기 중인 건은 취소되며 기존 공개본은 남습니다. **랭킹**에서 여러 모델을 선택해 재생하거나 공개 답안을 로컬에서 다시 채점할 수 있습니다. 파일 해시와 통계 검사는 실제 하드웨어를 증명하지 않습니다.

## Publish a previous run (Legacy)

In Projects → Settings, open **Publish a previous run**. Select a complete local Truth 200 run, enter its original app version and a public model name. The version is declared by the contributor. Choose MoE experts or Dense FFN and enter only that main weight format and bpw. Attach a matching file to calculate SHA-256 and size, or leave unknown values empty. Never substitute a section hash for the full file hash.

Review the account, settings, metrics and recalculated score. **Publish only this run** posts this record without changing automatic submission. A public Gist and issue contain the report, including answer hashes. Final answers are off by default. To share them, check **Share final answers for this run**, review the text and confirm. For a published Legacy run, select the same record and choose **Add answers to existing run**. The app matches the original answer hashes, keeps its scores and attaches text to the same public Gist. Empty responses, GPQA answers, reasoning, local labels and file paths are excluded. Public revisions may persist. Legacy reports have no verified start time and are grouped separately. Missing totals are displayed as a dash.

## Throughput
Total output and total input divide generated and processed prompt tokens respectively by elapsed benchmark seconds, including overlapping requests, waiting and grading. Processed prompt counts use server counts when available or input tokens less reported cache hits. Missing duration or incomplete token counts leave the corresponding rate unranked. Decode and prefill use accumulated request times. Prefill excludes cached requests. Rates are computed per run before taking the median.
