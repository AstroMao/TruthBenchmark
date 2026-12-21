# Community rankings · 1.4

[Public rankings](https://yunjingyu.github.io/TruthBenchmark-Results/) · [Collector and scoring](https://github.com/yunjingyu/TruthBenchmark-Results)

Reading rankings requires no GitHub login. To submit, install GitHub CLI in its standard Windows location and sign in with `gh auth login -h github.com -s gist`. The program uses the active GitHub CLI account. No shared GitHub API key is bundled.

1. Open Settings from Projects. Automatic submission is off by default.
2. Enable it, check the account, and pair a server URL and exact API model ID with a public name and engine. The matching address and internal ID stay local. Use a separate profile for each server/model pair. Only enter public information in the configuration fields.
3. Select model files (all shards), engine binary and local GPU if appropriate. These are optional declarations. SHA-256 is cached by path, length and modification time. For multiple shards the ID is SHA-256 of the newline-joined sorted hex digests. Size is the sum in bytes. File bpw is eight times bytes divided by your parameter count, including headers. Verify engine versions and server settings manually. Changing the server behind the same URL does not automatically update its profile.
4. Add/update the profile, review the preview and save. Only **new full-range Truth 200 runs** are eligible for automatic submission. Older records are never shared automatically. Private datasets, custom prompts and unknown inference fields stay local.
5. A public Gist records the session header at launch. Once all items finish, the app submits compressed per-question data and a GitHub issue linking the revision and checksum. A submission receipt is not a ranking guarantee. A stopped run does not submit partial answers. The public start header remains visible. Offline starts are marked for review. Pending submissions retry while the app runs. Turning off cancels queued submissions. Already public copies persist.

Only enable answer sharing if the generated final text can be published. The client omits GPQA answers, separate reasoning fields, prompts, local filenames, endpoints, API keys and raw extra options. Servers can mix private content into final answers. Check your server before opting in.

Select a model to see each run, move the question and attempt selectors, scrub answer text or regrade a shared final answer with the local grader. Select several models to compare. The 40-second replay is a presentation timeline. Per-answer scrubbing uses recorded samples. Missing counts stay blank. Use settings copies the sampling and schedule into the next new Truth 200 setup. Choose the server, model and matching engine options yourself. Check all settings before starting.

## 한국어

프로젝트 목록의 **설정**에서만 참여를 변경합니다. 기본은 끔입니다. GitHub CLI 로그인 후 서버 주소·모델 ID를 공개 프로필에 연결하고 **프로필 등록·갱신 → 설정 저장**을 누르세요. 등록 후 처음부터 시작한 Truth 200 전체 실행만 대상입니다. 모델이나 엔진 파일을 교체하면 프로필을 다시 확인하세요.

참여 시 시작 정보부터 GitHub 계정과 함께 공개됩니다. 최종 답변 공개는 별도 선택입니다. 전송을 끄면 대기 중인 건은 취소되며 기존 공개본은 남습니다. **랭킹**에서 여러 모델을 선택해 재생하거나 공개 답안을 로컬에서 다시 채점할 수 있습니다. 파일 해시와 통계 검사는 실제 하드웨어를 증명하지 않습니다.

## Publish a previous run (Legacy)

In Projects → Settings, open **Publish a previous run**. Select a complete local Truth 200 run, enter its original app version and a public model name. The version is declared by the contributor. Choose MoE experts or Dense FFN and enter only that main weight format and bpw. Attach a matching file to calculate SHA-256 and size, or leave unknown values empty. Never substitute a section hash for the full file hash.

Review the account, settings, metrics and recalculated score. **Publish only this run** posts this record without changing automatic submission. A public Gist and issue contain the report, including answer hashes. Final answers are off by default. To share them, check **Share final answers for this run**, review the text and confirm. For a published Legacy run, select the same record and choose **Add answers to existing run**. The app matches the original answer hashes, keeps its scores and attaches text to the same public Gist. Empty responses, GPQA answers, reasoning, local labels and file paths are excluded. Public revisions may persist. Legacy reports have no verified start time and are grouped separately. Missing totals are displayed as a dash.
