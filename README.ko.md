<p align="center">
  <a href="https://github.com/yunjingyu/TruthBenchmark"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/truth-dark.svg">
    <img src="assets/truth-light.svg" width="480" alt="Truth Benchmark">
  </picture></a>
</p>

<p align="center">
  <strong>같은 문항에서 모델별 정답과 토큰 사용량을 비교하세요.</strong><br>
  <sub>Windows x64 &nbsp;·&nbsp; OpenAI-compatible API &nbsp;·&nbsp; English / 한국어 &nbsp;·&nbsp; <a href="https://github.com/yunjingyu">BaireDon</a></sub>
</p>

<p align="center">
  <a href="README.md">English</a> &nbsp;·&nbsp;
  <a href="https://github.com/yunjingyu/TruthBenchmark/releases/latest"><strong>Windows 다운로드</strong></a> &nbsp;·&nbsp;
  <a href="#설치">한 줄 설치</a> &nbsp;·&nbsp;
  <a href="#월드-벤치마크-랭킹">랭킹</a> &nbsp;·&nbsp;
  <a href="assets/comparison.png">비교 보드</a> &nbsp;·&nbsp;
  <a href="docs/video.md">영상 저장</a> &nbsp;·&nbsp;
  <a href="CONTRIBUTING.md">기여</a> &nbsp;·&nbsp;
  <a href="LICENSE">MIT</a>
</p>

<p align="center">
  <a href="assets/mistral-nano-vs-qwen4.gif"><img src="assets/mistral-nano-vs-qwen4.gif" width="100%" alt="Mistral 5 Nano와 Qwen4의 200문항 비교"></a>
</p>

<p align="center">
  <a href="assets/nano-dual-live-26a9bc4e.gif"><img src="assets/nano-dual-live-26a9bc4e.gif" width="100%" alt="Mistral 5 Nano 두 팩이 51번을 동시에 풀고 우측 패널에 각 Python 답변이 표시됩니다. 둘 다 테스트 43개를 통과했습니다."></a>
</p>

**GPU 한 장으로도 비교할 수 있어요.** 모델을 하나씩 실행한 뒤 저장된 기록을 함께 열면 됩니다. 서버가 여러 대라면 동시에 실행할 수 있습니다.

## [월드 벤치마크 랭킹](https://yunjingyu.github.io/TruthBenchmark-Results/)

모델명이나 양자화 형식으로 기록을 찾고 정답률, 속도, 토큰 사용량, 용량 순으로 비교할 수 있습니다. 아래는 Mistral 5 Nano 두 팩의 200문항 기록을 재생한 뒤 디코드 속도순으로 전환하는 모습입니다.

<p align="center">
  <a href="https://yunjingyu.github.io/TruthBenchmark-Results/"><img src="assets/world-benchmark-rankings-4f899667.gif" width="100%" alt="Mistral 5 Nano 4.88 bpw와 4.38 bpw의 200문항 정답률과 디코드 순위 변화"></a>
</p>

## 설치

설치할 폴더만 바꾸고 명령 프롬프트에서 실행하세요. 처음 설치할 때는 새 폴더를 지정합니다.

```bat
curl.exe -fsSL "https://github.com/yunjingyu/TruthBenchmark/releases/latest/download/Install.cmd" -o "%TEMP%\TruthInstall.cmd" && "%TEMP%\TruthInstall.cmd" "D:\Tools\Truth Benchmark"
```

[최신 릴리스](https://github.com/yunjingyu/TruthBenchmark/releases/latest)에서 설치 EXE나 포터블 ZIP을 직접 받을 수도 있습니다. 자동 업데이트는 프로젝트 홈에서 앱을 종료할 때 적용합니다. [설치 및 업데이트 설정](docs/release.md)

## 첫 실행

<table>
  <tr><th>문제집 준비</th><th>평가 방식 선택</th><th>서버 연결</th></tr>
  <tr align="center"><td width="33%"><a href="assets/setup.png"><img src="assets/setup.png" width="100%" alt="setup"></a></td><td width="33%"><a href="assets/project.png"><img src="assets/project.png" width="100%" alt="project"></a></td><td width="33%"><a href="assets/connect.png"><img src="assets/connect.png" width="100%" alt="connect"></a></td></tr>
</table>

**원본에서 200문항 받기**를 누르면 Hugging Face의 AIME·LiveCodeBench·IFEval과 [GPQA 연구진의 공식 GitHub](https://github.com/idavidrein/gpqa#dataset-download)에서 자료를 받습니다. 앱은 수학·코딩·과학 추론·지시 이행 각 50문항을 지정된 순서로 구성합니다. 문항·정답·시드와 코딩 테스트 1,971개를 포함한 데이터 전체를 SHA-256으로 대조합니다.

이미 원본이 있으면 **기존 Truth 200 열기**에서 `problems-full.json` 또는 `truth200.json.gz`를 선택하세요. 같은 검증을 통과한 파일만 사용할 수 있습니다. 사용자 제작 [JSON·JSONL 문제집](docs/packs.md)은 초기 준비가 끝난 뒤 홈에서 가져옵니다.

- Windows용 CPython 3.13.17은 설치판에 들어 있습니다. 기존 파일을 써도 첫 채점기 준비에는 인터넷이 필요합니다. GitHub와 PyPI 등에서 WASI Python, Wasmtime, IFEval과 문장 분리 자료를 받습니다.
- 준비가 끊기면 **다시 받기**를 누르세요. 검증을 마친 분야별 캐시를 재사용합니다. 로컬 파일을 다시 고르려면 **기존 Truth 200 열기**를 누르세요. 준비 후에는 로컬에서 채점할 수 있습니다.
- 실행하면 선택한 모델 서버로 문제가 전송됩니다. [GPQA 연구진의 요청](https://arxiv.org/pdf/2311.12022#page=2)에 따라 예제 원문·보기·이를 드러내는 답변이나 화면 캡처를 온라인에 게시하지 마세요.

## 실행과 비교

<img src="assets/truth-200.svg" width="100%" alt="수학, 코딩, 과학 추론, 지시 이행 각 50문항">

1. 프로젝트에 문제집을 지정합니다. **서버 연결 · 실행**에서 서버 주소와 모델 ID를 입력하고 연결을 확인한 뒤 저장합니다. API 키는 저장하지 않습니다.
2. **평가 방식**은 문항별 판정 기준입니다. Quick은 1회, Standard는 3회 중 2회 이상 정답, Custom은 반복 횟수와 통과 기준을 직접 정합니다.
3. 서버별로 순차 실행과 병렬 실행을 선택합니다. 병렬 실행의 **동시 문항 수**는 기본 3개이며 변경할 수 있습니다. 같은 모델의 독립 벤치 3개를 시작하는 프리셋은 결과를 세 기록으로 나눕니다.
4. 모델별 생성 속도는 `tok/s`로 표시합니다. 병렬 실행 시 모든 활성 요청의 속도를 알면 합계도 표시합니다. 오른쪽에서 문항 번호를 고정하면 새 출력이 와도 그 번호를 기준으로 모델별 답변과 판정을 비교할 수 있습니다. **실시간**을 눌러 진행 위치로 돌아갑니다.
5. 바로 중지하면 미완료 응답은 저장하지 않습니다. **이번 문항 후 중지**는 진행 중인 답변까지만 채점·저장하고 새 요청을 보내지 않습니다. 이어서 실행하면 저장된 판정은 유지하고 미완료 회차부터 다시 요청합니다.
6. **프로젝트 삭제** 후에도 실행 기록은 남습니다. 같은 문제집의 다른 프로젝트에서 **기록 연결**로 다시 사용할 수 있습니다.

## 서버별 추론 설정

**서버 연결 · 실행 → 추론 설정**에서 서버가 지원하는 방식에 따라 `reasoning_effort`로 추론 강도를 정하거나 `chat_template_kwargs.enable_thinking`으로 추론을 켜고 끕니다. `top_k`와 `min_p`도 서버별로 지정할 수 있습니다.

비교 보드의 **실행 설정**에서 기록에 저장된 값을 확인합니다. 이어풀기는 기존 설정을 유지합니다. 설정을 바꿔 비교하려면 새 모델을 추가하고 **설정 가져오기**로 기존 값을 불러와 수정하세요.

## 프로젝트 간 토큰 비교

프로젝트 홈에서 **프로젝트 간 토큰 비교**를 누르고 같은 문제집을 쓴 여러 프로젝트의 모델 기록을 선택하세요. 여러 프로젝트에 연결된 동일 기록은 한 번만 선택할 수 있습니다. 현재 프로젝트 안에서는 비교 보드의 **토큰 비교**를 엽니다.

- 기본 화면인 **한눈에 보기**에서 모델별 누적 생성 토큰 수와 정답률을 차트로 비교합니다. 선택한 모든 모델에 채점 결과와 생성 토큰 수가 있는 공통 문항만 집계합니다. 문항별 채점표에서 칸을 누르면 해당 문항의 모델별 답변을 비교할 수 있습니다.
- **문항별 표** 탭에서는 토큰 수를 평균·합계·개별 회차로 비교합니다. 정답이 갈린 문항이나 모두 맞힌 문항, 한도 초과 문항을 골라 토큰 차이순으로 정렬할 수 있습니다. 토큰 수를 누르면 해당 회차의 채점 근거와 저장된 답변이 열립니다.
- **Quick · Standard · Custom · 원본 기록** 중 하나를 고르면 저장된 회차를 해당 기준으로 다시 집계합니다. 원본 기록은 전체 회차 중 두 번 이상 맞히면 정답입니다.

## 영상과 빌드

채점이 끝난 연속 구간을 선택해 한글·영문 비교 영상을 저장할 수 있습니다. 영상 창의 **FFmpeg 받기**를 누르거나 PATH의 libx264 지원 FFmpeg를 사용합니다. 기본 출력은 MP4 1080p 30fps 40초입니다. [영상 저장](docs/video.md)

소스에서 설치판을 만들려면 [Windows 빌드 안내](docs/build.md)에 따라 `.\build-public.cmd`를 실행합니다. [자료 출처와 배포 조건](docs/distribution.md)도 확인하세요.

© 2026 BaireDon · [MIT](LICENSE) · [기여 및 AI PR](CONTRIBUTING.md) · [보안](SECURITY.md) · [고지](NOTICE.txt)

[커뮤니티 랭킹](https://yunjingyu.github.io/TruthBenchmark-Results/) · [참여 설정과 공개 범위](docs/community.md)
