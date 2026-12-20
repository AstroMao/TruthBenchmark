# Windows x64 빌드 · 1.3.3

공개판은 저장소 루트에서 PowerShell로 다음 명령을 실행합니다.

```powershell
.\build-public.cmd
```

## 개발 PC 준비

- Windows PowerShell 5.1, [Tauri용 Microsoft C++ 빌드 도구와 Windows SDK, WebView2](https://v2.tauri.app/start/prerequisites/)
- 안정 버전 Rust와 Cargo, `x86_64-pc-windows-msvc` 도구 체인
- Node.js `^20.19.0 || >=22.12.0`과 npm, Python 3.10 이상
- CPython 내장 배포판, npm·Cargo 의존성 및 Tauri 빌드 도구를 받을 인터넷 연결

이 조건은 개발 PC용입니다. 설치판 사용자는 Python, Rust, Node.js를 별도로 설치할 필요가 없습니다. PC에 WebView2가 없으면 [NSIS 설치기](https://v2.tauri.app/distribute/windows-installer/)가 내려받습니다.

## 공개판 산출물

빌드마다 `artifacts\public-<고유 번호>\` 아래에 새 폴더를 만듭니다. [공개판 준비 스크립트](../scripts/prepare_public.py)가 지정된 소스를 복사해 ZIP을 만든 다음 Windows용 CPython 3.13.17을 검증하고 첫 실행 스크립트·문항 선택 정보·표시 제목을 구성합니다. 기존 `resources/`, 개인 기록, `TRUTH_PACK`과 `TRUTH_TITLES`는 사용하지 않습니다.

`npm ci`가 프런트엔드 의존성을 준비하고 라이선스 고지를 수집한 뒤 `npm run tauri build -- --bundles nsis`가 설치판을 만듭니다. 최종 사용자용 산출물은 `artifacts/Truth-Benchmark-1.3.3-windows-x64/`에 모입니다. EXE·포터블 ZIP·공개 소스 ZIP·사용 안내·SHA256SUMS를 포함합니다. 서명된 업데이트 정보와 온라인 설치 스크립트는 `build-release.cmd`로 생성합니다. [설치와 업그레이드 안내](release.md)

빌드 중간 폴더에는 다음 파일이 있습니다.

| 용도 | 경로 |
|---|---|
| 공개 소스 | `Truth-Benchmark-public-source.zip` |
| Windows 설치판 | `src-tauri\target\release\bundle\nsis\` |

공개판 ID는 `io.bairedon.truthbench.public`입니다. 첫 실행 시 [Truth 200 준비 절차](packs.md)에 따라 원본 200문항과 채점기를 사용자 PC에 구성합니다. 로컬 원본을 선택해도 첫 채점기 설치에는 인터넷이 필요합니다. 동영상 저장은 앱에서 FFmpeg를 받거나 PATH에 있는 libx264 지원 FFmpeg를 사용합니다.

## PR 빌드

GitHub Actions는 PR 및 수동 실행에 GitHub 호스팅 Windows 러너를 사용합니다. 저장소 읽기 권한으로 서명과 업로드 없이 공개 빌드만 확인합니다.


## 개인판 전용

개인용 저장소에서 승인된 원본 파일을 지정합니다. 공개 소스 ZIP에는 개인판 명령과 전용 준비 파일이 없습니다.

```powershell
$env:TRUTH_PACK = 'D:\Private\Truth\problems-full.json'
$env:TRUTH_TITLES = 'D:\Private\Truth\titles'
.\build.cmd
```

`TRUTH_TITLES`는 선택 사항입니다. 지정할 때는 원본 문항 순서대로 한 줄씩 200개 제목을 담은 UTF-8 파일 `race-topics.ko.txt`, `race-topics.en.txt`를 준비합니다. 생략하면 문항 ID를 제목으로 사용합니다. 검증된 `resources/pack/truth200.json.gz`와 `truth200.sha256`이 있으면 두 환경 변수를 비워 두고 `.\build.cmd`로 다시 빌드할 수 있습니다.

개인판은 전용 채점기, FFmpeg와 `resources/records/`에 있는 기존 모델 응답까지 설치판에 담습니다.
